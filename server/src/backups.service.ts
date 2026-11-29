import { BadRequestException, Inject, Injectable, NotFoundException, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import {
  Doors,
  type AuthDoor,
  type DbDoor,
  type KubeDoor,
  type SettingsDoor
} from '@orchardlabs/graft-sdk/server';
import { randomBytes } from 'node:crypto';
import { createVolumeJob, getJobState, type KubeConfigLike } from './k8s';
import { s3BucketUsage, s3DeleteObject, s3ObjectSize, type BucketUsage, type S3Config } from './s3';

type VolumeRow = {
  id: string;
  deployment_id: string;
  deployment_name: string;
  deployment_display_name: string | null;
  deployment_status: string;
  namespace: string;
  project_id: string;
  project_name: string;
  project_slug: string;
  organization_id: string;
  volume_name: string;
  mount_path: string;
  pvc_name: string;
  storage_size: string | null;
  observed_capacity: string | null;
  phase: string | null;
};

export type BackupRunRow = {
  id: string;
  organization_id: string;
  project_id: string;
  deployment_id: string;
  volume_name: string;
  pvc_name: string;
  namespace: string;
  action: 'backup' | 'restore';
  status: 'running' | 'succeeded' | 'failed';
  s3_key: string;
  size_bytes: string | null;
  job_name: string | null;
  error: string | null;
  triggered_by: string | null;
  started_at: string;
  finished_at: string | null;
};

export type ScheduleRow = {
  deployment_id: string;
  organization_id: string;
  project_id: string;
  enabled: boolean;
  interval_hours: number;
  keep_last: number;
  last_run_at: string | null;
  next_run_at: string | null;
};

@Injectable()
export class VolumeBackupsService implements OnModuleInit, OnModuleDestroy {
  private jobTimer: ReturnType<typeof setInterval> | null = null;
  private scheduleTimer: ReturnType<typeof setInterval> | null = null;
  // ponytail: 60s in-memory bucket usage cache so 5s UI polling doesn't spam B2 ListObjectsV2
  private usageCache: { key: string; at: number; data: BucketUsage } | null = null;

  constructor(
    @Inject(Doors.db) private readonly db: DbDoor,
    @Inject(Doors.kube) private readonly kube: KubeDoor,
    @Inject(Doors.settings) private readonly settings: SettingsDoor,
    @Inject(Doors.auth) private readonly auth: AuthDoor
  ) {}

  onModuleInit() {
    this.jobTimer = setInterval(() => {
      void this.pollRunningJobs().catch(() => {});
    }, 15_000);
    this.scheduleTimer = setInterval(() => {
      void this.tickSchedules().catch(() => {});
    }, 60_000);
  }

  onModuleDestroy() {
    if (this.jobTimer) clearInterval(this.jobTimer);
    if (this.scheduleTimer) clearInterval(this.scheduleTimer);
  }

  getS3Config(): S3Config | null {
    const endpoint = this.settings.value('storage', 'endpoint') || process.env.BACKUP_R2_ENDPOINT || '';
    const bucket = this.settings.value('storage', 'bucket') || process.env.BACKUP_R2_BUCKET || '';
    const region = this.settings.value('storage', 'region') || process.env.BACKUP_R2_REGION || 'auto';
    const accessKeyId = this.settings.value('storage', 'accessKeyId') || process.env.BACKUP_R2_ACCESS_KEY_ID || '';
    const secretAccessKey =
      this.settings.value('storage', 'secretAccessKey') || process.env.BACKUP_R2_SECRET_ACCESS_KEY || '';
    const prefix = (this.settings.value('storage', 'prefix') || 'volume-backups').replace(/^\/+|\/+$/g, '');

    if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) return null;
    return { endpoint, bucket, region, accessKeyId, secretAccessKey, prefix };
  }

  private getKc(): KubeConfigLike {
    const kc = this.kube.kc as unknown as KubeConfigLike | null;
    if (!kc) throw new BadRequestException('Kubernetes client is not available');
    return kc;
  }

  async getOverview(organizationId: string, userId: string) {
    await this.auth.requireOrgMember(organizationId, userId);
    const visibleProjects = await this.auth.listVisibleProjectIds(organizationId, userId);

    const volRes = await this.db.query<VolumeRow>(
      `SELECT dv.id, dv.deployment_id, d.name AS deployment_name, d.display_name AS deployment_display_name,
              d.status AS deployment_status, d.namespace, p.id AS project_id, p.name AS project_name,
              p.slug AS project_slug, p.organization_id, dv.name AS volume_name, dv.mount_path,
              dv.pvc_name, dv.storage_size, dv.observed_capacity, dv.phase
       FROM public.deployment_volumes dv
       JOIN public.deployments d ON d.id = dv.deployment_id
       JOIN public.projects p ON p.id = d.project_id
       WHERE p.organization_id = $1
         AND dv.type = 'pvc'
         AND dv.pvc_name IS NOT NULL
         AND ($2::uuid[] IS NULL OR p.id = ANY($2::uuid[]))
       ORDER BY p.name, d.name, dv.name`,
      [organizationId, visibleProjects]
    );

    const runsRes = await this.db.query<BackupRunRow>(
      `SELECT * FROM backup_runs
       WHERE organization_id = $1
         AND ($2::uuid[] IS NULL OR project_id = ANY($2::uuid[]))
       ORDER BY started_at DESC
       LIMIT 50`,
      [organizationId, visibleProjects]
    );

    const schedRes = await this.db.query<ScheduleRow>(
      `SELECT * FROM backup_schedules
       WHERE organization_id = $1
         AND ($2::uuid[] IS NULL OR project_id = ANY($2::uuid[]))`,
      [organizationId, visibleProjects]
    );

    const schedMap = new Map(schedRes.rows.map((s) => [s.deployment_id, s]));
    const depMap = new Map<
      string,
      {
        deploymentId: string;
        name: string;
        status: string;
        namespace: string;
        projectId: string;
        projectName: string;
        projectSlug: string;
        volumes: Array<{
          id: string;
          name: string;
          mountPath: string;
          pvcName: string;
          size: string;
          phase: string | null;
        }>;
        schedule: ScheduleRow | null;
        lastBackup: BackupRunRow | null;
      }
    >();

    for (const v of volRes.rows) {
      let entry = depMap.get(v.deployment_id);
      if (!entry) {
        entry = {
          deploymentId: v.deployment_id,
          name: v.deployment_display_name || v.deployment_name,
          status: v.deployment_status,
          namespace: v.namespace,
          projectId: v.project_id,
          projectName: v.project_name,
          projectSlug: v.project_slug,
          volumes: [],
          schedule: schedMap.get(v.deployment_id) ?? null,
          lastBackup: runsRes.rows.find((r) => r.deployment_id === v.deployment_id && r.action === 'backup') ?? null
        };
        depMap.set(v.deployment_id, entry);
      }
      entry.volumes.push({
        id: v.id,
        name: v.volume_name,
        mountPath: v.mount_path,
        pvcName: v.pvc_name,
        size: v.observed_capacity || v.storage_size || '1Gi',
        phase: v.phase
      });
    }

    const s3 = this.getS3Config();
    const quotaGb = Math.max(1, Number(this.settings.value('storage', 'quotaGb')) || 10);
    let usage: BucketUsage | null = null;
    if (s3) {
      const cacheKey = `${s3.endpoint}|${s3.bucket}|${s3.prefix}`;
      if (this.usageCache && this.usageCache.key === cacheKey && Date.now() - this.usageCache.at < 60_000) {
        usage = this.usageCache.data;
      } else {
        usage = await s3BucketUsage(s3).catch(() => null);
        if (usage) this.usageCache = { key: cacheKey, at: Date.now(), data: usage };
      }
    }

    return {
      storageConfigured: Boolean(s3),
      bucket: s3?.bucket ?? null,
      prefix: s3?.prefix ?? 'volume-backups',
      quotaBytes: quotaGb * 1_000_000_000,
      usage,
      deployments: [...depMap.values()],
      recentRuns: runsRes.rows.map((r) => ({
        ...r,
        size_bytes: r.size_bytes !== null ? Number(r.size_bytes) : null
      }))
    };
  }

  async getDeploymentBackups(deploymentId: string, userId: string) {
    const dep = await this.loadDeploymentMeta(deploymentId);
    await this.auth.requireProjectView(dep.project_id, userId);

    const volRes = await this.db.query<{
      id: string;
      name: string;
      mount_path: string;
      pvc_name: string;
      storage_size: string | null;
      observed_capacity: string | null;
      phase: string | null;
    }>(
      `SELECT id, name, mount_path, pvc_name, storage_size, observed_capacity, phase
       FROM public.deployment_volumes
       WHERE deployment_id = $1 AND type = 'pvc' AND pvc_name IS NOT NULL
       ORDER BY name`,
      [deploymentId]
    );

    const runsRes = await this.db.query<BackupRunRow>(
      `SELECT * FROM backup_runs WHERE deployment_id = $1 ORDER BY started_at DESC LIMIT 50`,
      [deploymentId]
    );

    const schedRes = await this.db.query<ScheduleRow>(
      `SELECT * FROM backup_schedules WHERE deployment_id = $1`,
      [deploymentId]
    );

    const s3 = this.getS3Config();
    return {
      storageConfigured: Boolean(s3),
      bucket: s3?.bucket ?? null,
      volumes: volRes.rows.map((v) => ({
        id: v.id,
        name: v.name,
        mountPath: v.mount_path,
        pvcName: v.pvc_name,
        size: v.observed_capacity || v.storage_size || '1Gi',
        phase: v.phase
      })),
      schedule: schedRes.rows[0] ?? {
        deployment_id: deploymentId,
        organization_id: dep.organization_id,
        project_id: dep.project_id,
        enabled: false,
        interval_hours: 24,
        keep_last: 7,
        last_run_at: null,
        next_run_at: null
      },
      runs: runsRes.rows.map((r) => ({
        ...r,
        size_bytes: r.size_bytes !== null ? Number(r.size_bytes) : null
      }))
    };
  }

  async triggerDeploymentBackup(deploymentId: string, userId: string | null, volumeName?: string) {
    const dep = await this.loadDeploymentMeta(deploymentId);
    if (userId) await this.auth.requireProjectEdit(dep.project_id, userId);

    const s3 = this.getS3Config();
    if (!s3) {
      throw new BadRequestException(
        'Backup storage is not configured. Set S3 / Backblaze B2 credentials under Instance admin → Configuration.'
      );
    }

    const volRes = await this.db.query<{ name: string; pvc_name: string }>(
      `SELECT name, pvc_name FROM public.deployment_volumes
       WHERE deployment_id = $1 AND type = 'pvc' AND pvc_name IS NOT NULL
         AND ($2::text IS NULL OR name = $2::text)`,
      [deploymentId, volumeName ?? null]
    );
    if (volRes.rows.length === 0) {
      throw new BadRequestException('No PVC volumes attached to this deployment');
    }

    const kc = this.getKc();
    const created: BackupRunRow[] = [];

    for (const vol of volRes.rows) {
      const ts = new Date().toISOString().replace(/[:.]/g, '-');
      const shortId = randomBytes(3).toString('hex');
      const s3Key = `${s3.prefix}/${dep.namespace}/${dep.name}/${vol.pvc_name}/${ts}-${shortId}.tar.gz`;
      const jobName = `vol-bak-${shortId}-${Date.now().toString(36)}`.slice(0, 60);

      const ins = await this.db.query<BackupRunRow>(
        `INSERT INTO backup_runs (organization_id, project_id, deployment_id, volume_name, pvc_name, namespace, action, status, s3_key, job_name, triggered_by)
         VALUES ($1, $2, $3, $4, $5, $6, 'backup', 'running', $7, $8, $9)
         RETURNING *`,
        [dep.organization_id, dep.project_id, deploymentId, vol.name, vol.pvc_name, dep.namespace, s3Key, jobName, userId ?? 'schedule']
      );

      try {
        await createVolumeJob(kc, {
          namespace: dep.namespace,
          jobName,
          pvcName: vol.pvc_name,
          action: 'backup',
          s3,
          s3Key
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await this.db.query(
          `UPDATE backup_runs SET status = 'failed', error = $2, finished_at = NOW() WHERE id = $1`,
          [ins.rows[0].id, msg]
        );
        throw err;
      }

      created.push(ins.rows[0]);
    }

    return { started: created.length, runs: created };
  }

  async triggerAllOrgBackups(organizationId: string, userId: string) {
    await this.auth.requireOrgAdmin(organizationId, userId);
    const overview = await this.getOverview(organizationId, userId);
    const results: Array<{ deploymentId: string; started: number; error?: string }> = [];
    for (const dep of overview.deployments) {
      try {
        const r = await this.triggerDeploymentBackup(dep.deploymentId, userId);
        results.push({ deploymentId: dep.deploymentId, started: r.started });
      } catch (err) {
        results.push({
          deploymentId: dep.deploymentId,
          started: 0,
          error: err instanceof Error ? err.message : String(err)
        });
      }
    }
    return { results };
  }

  async restoreBackup(backupId: string, userId: string) {
    const res = await this.db.query<BackupRunRow>(`SELECT * FROM backup_runs WHERE id = $1`, [backupId]);
    const orig = res.rows[0];
    if (!orig) throw new NotFoundException('Backup not found');
    if (orig.action !== 'backup' || orig.status !== 'succeeded') {
      throw new BadRequestException('Only completed backups can be restored');
    }

    await this.auth.requireProjectEdit(orig.project_id, userId);
    const s3 = this.getS3Config();
    if (!s3) throw new BadRequestException('Backup storage is not configured');

    const shortId = randomBytes(3).toString('hex');
    const jobName = `vol-res-${shortId}-${Date.now().toString(36)}`.slice(0, 60);

    const ins = await this.db.query<BackupRunRow>(
      `INSERT INTO backup_runs (organization_id, project_id, deployment_id, volume_name, pvc_name, namespace, action, status, s3_key, job_name, triggered_by)
       VALUES ($1, $2, $3, $4, $5, $6, 'restore', 'running', $7, $8, $9)
       RETURNING *`,
      [orig.organization_id, orig.project_id, orig.deployment_id, orig.volume_name, orig.pvc_name, orig.namespace, orig.s3_key, jobName, userId]
    );

    try {
      await createVolumeJob(this.getKc(), {
        namespace: orig.namespace,
        jobName,
        pvcName: orig.pvc_name,
        action: 'restore',
        s3,
        s3Key: orig.s3_key
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.db.query(
        `UPDATE backup_runs SET status = 'failed', error = $2, finished_at = NOW() WHERE id = $1`,
        [ins.rows[0].id, msg]
      );
      throw err;
    }

    return ins.rows[0];
  }

  async deleteBackup(backupId: string, userId: string) {
    const res = await this.db.query<BackupRunRow>(`SELECT * FROM backup_runs WHERE id = $1`, [backupId]);
    const row = res.rows[0];
    if (!row) throw new NotFoundException('Backup not found');

    await this.auth.requireProjectEdit(row.project_id, userId);
    const s3 = this.getS3Config();
    if (s3 && row.action === 'backup' && row.status === 'succeeded') {
      await s3DeleteObject(s3, row.s3_key).catch(() => {});
    }
    await this.db.query(`DELETE FROM backup_runs WHERE id = $1`, [backupId]);
    this.usageCache = null;
    return { deleted: true };
  }

  async saveSchedule(
    deploymentId: string,
    userId: string,
    body: { enabled: boolean; intervalHours: number; keepLast: number }
  ) {
    const dep = await this.loadDeploymentMeta(deploymentId);
    await this.auth.requireProjectEdit(dep.project_id, userId);

    const intervalHours = Math.max(1, Math.min(720, Math.round(Number(body.intervalHours) || 24)));
    const keepLast = Math.max(1, Math.min(100, Math.round(Number(body.keepLast) || 7)));
    const nextRun = body.enabled ? new Date(Date.now() + intervalHours * 3600_000) : null;

    const res = await this.db.query<ScheduleRow>(
      `INSERT INTO backup_schedules (deployment_id, organization_id, project_id, enabled, interval_hours, keep_last, next_run_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
       ON CONFLICT (deployment_id) DO UPDATE SET
         enabled = EXCLUDED.enabled,
         interval_hours = EXCLUDED.interval_hours,
         keep_last = EXCLUDED.keep_last,
         next_run_at = EXCLUDED.next_run_at,
         updated_at = NOW()
       RETURNING *`,
      [deploymentId, dep.organization_id, dep.project_id, Boolean(body.enabled), intervalHours, keepLast, nextRun]
    );
    return res.rows[0];
  }

  private async loadDeploymentMeta(deploymentId: string) {
    const res = await this.db.query<{
      id: string;
      name: string;
      namespace: string;
      project_id: string;
      organization_id: string;
    }>(
      `SELECT d.id, d.name, d.namespace, p.id AS project_id, p.organization_id
       FROM public.deployments d
       JOIN public.projects p ON p.id = d.project_id
       WHERE d.id = $1`,
      [deploymentId]
    );
    if (!res.rows[0]) throw new NotFoundException('Deployment not found');
    return res.rows[0];
  }

  private async pollRunningJobs() {
    if (!this.kube.isLeader()) return;
    const running = await this.db.query<BackupRunRow>(
      `SELECT * FROM backup_runs WHERE status = 'running' AND job_name IS NOT NULL`
    );
    if (!running.rows.length) return;

    const kc = this.getKc();
    const s3 = this.getS3Config();

    for (const run of running.rows) {
      const state = await getJobState(kc, run.namespace, run.job_name!);
      if (state === 'running') continue;
      if (state === 'succeeded') {
        const size = s3 && run.action === 'backup' ? await s3ObjectSize(s3, run.s3_key).catch(() => null) : null;
        await this.db.query(
          `UPDATE backup_runs SET status = 'succeeded', size_bytes = $2, finished_at = NOW() WHERE id = $1`,
          [run.id, size]
        );
        this.usageCache = null;
        if (run.action === 'backup') {
          await this.pruneOldBackups(run.deployment_id, run.pvc_name).catch(() => {});
        }
      } else {
        await this.db.query(
          `UPDATE backup_runs SET status = 'failed', error = $2, finished_at = NOW() WHERE id = $1`,
          [run.id, state.failed]
        );
      }
    }
  }

  private async tickSchedules() {
    if (!this.kube.isLeader()) return;
    if (!this.getS3Config()) return;

    const due = await this.db.query<ScheduleRow>(
      `SELECT * FROM backup_schedules WHERE enabled = TRUE AND next_run_at IS NOT NULL AND next_run_at <= NOW()`
    );
    for (const sched of due.rows) {
      const next = new Date(Date.now() + sched.interval_hours * 3600_000);
      await this.db.query(
        `UPDATE backup_schedules SET last_run_at = NOW(), next_run_at = $2, updated_at = NOW() WHERE deployment_id = $1`,
        [sched.deployment_id, next]
      );
      await this.triggerDeploymentBackup(sched.deployment_id, null).catch(() => {});
    }
  }

  private async pruneOldBackups(deploymentId: string, pvcName: string) {
    const schedRes = await this.db.query<{ keep_last: number }>(
      `SELECT keep_last FROM backup_schedules WHERE deployment_id = $1`,
      [deploymentId]
    );
    const keepLast = schedRes.rows[0]?.keep_last ?? 7;

    const old = await this.db.query<BackupRunRow>(
      `SELECT * FROM backup_runs
       WHERE deployment_id = $1 AND pvc_name = $2 AND action = 'backup' AND status = 'succeeded'
       ORDER BY started_at DESC
       OFFSET $3`,
      [deploymentId, pvcName, keepLast]
    );
    const s3 = this.getS3Config();
    for (const row of old.rows) {
      if (s3) await s3DeleteObject(s3, row.s3_key).catch(() => {});
      await this.db.query(`DELETE FROM backup_runs WHERE id = $1`, [row.id]);
    }
  }
}
