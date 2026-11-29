<script lang="ts">
  import { onDestroy } from 'svelte';
  import type { HostApi, HostOrg } from '@orchardlabs/graft-sdk/client';
  import Icon from './Icon.svelte';
  import {
    Alert,
    Badge,
    Button,
    CapacityList,
    EmptyState,
    IconTile,
    List,
    ListRow,
    Page,
    PageHeader,
    RelativeTime,
    SectionCard,
    Spinner,
    Stack
  } from '@orchardlabs/graft-ui';

  let { host }: { host: HostApi } = $props();

  type BackupRun = {
    id: string;
    deployment_id: string;
    volume_name: string;
    pvc_name: string;
    action: 'backup' | 'restore';
    status: 'running' | 'succeeded' | 'failed';
    size_bytes: number | null;
    error: string | null;
    started_at: string;
    finished_at: string | null;
  };

  type BucketUsage = {
    totalBytes: number;
    totalObjects: number;
    volumeBytes: number;
    volumeObjects: number;
    otherBytes: number;
    otherObjects: number;
  };

  type OverviewData = {
    storageConfigured: boolean;
    bucket: string | null;
    prefix: string;
    quotaBytes: number;
    usage: BucketUsage | null;
    deployments: Array<{
      deploymentId: string;
      name: string;
      status: string;
      projectId: string;
      projectName: string;
      projectSlug: string;
      volumes: Array<{ id: string; name: string; mountPath: string; pvcName: string; size: string }>;
      schedule: { enabled: boolean; interval_hours: number; keep_last: number } | null;
      lastBackup: BackupRun | null;
    }>;
    recentRuns: BackupRun[];
  };

  let currentOrg = $state<HostOrg | null>(null);
  let data = $state<OverviewData | null>(null);
  let loading = $state(true);
  let busy = $state<string | null>(null);
  let error = $state<string | null>(null);
  let pollTimer: ReturnType<typeof setInterval> | null = null;

  $effect(() => {
    return host.stores.org.subscribe((o) => {
      currentOrg = o;
    });
  });

  function formatBytes(n: number | null | undefined): string {
    if (n === null || n === undefined) return '—';
    if (n < 1000) return `${n} B`;
    if (n < 1_000_000) return `${(n / 1000).toFixed(1)} KB`;
    if (n < 1_000_000_000) return `${(n / 1_000_000).toFixed(1)} MB`;
    return `${(n / 1_000_000_000).toFixed(2)} GB`;
  }

  function toneFor(status: string): 'positive' | 'danger' | 'warning' | 'neutral' {
    if (status === 'succeeded') return 'positive';
    if (status === 'failed') return 'danger';
    if (status === 'running') return 'warning';
    return 'neutral';
  }

  const capacityItems = $derived.by(() => {
    if (!data?.usage) return [];
    const u = data.usage;
    const max = data.quotaBytes || 10_000_000_000;
    return [
      {
        id: 'total',
        label: `Totale bucket (${data.bucket})`,
        detail: `${u.totalObjects} bestanden`,
        value: u.totalBytes,
        max
      },
      {
        id: 'volumes',
        label: `Volume backups (${data.prefix}/)`,
        detail: `${u.volumeObjects} archieven`,
        value: u.volumeBytes,
        max
      },
      {
        id: 'other',
        label: 'Overig (o.a. Postgres backups)',
        detail: `${u.otherObjects} bestanden`,
        value: u.otherBytes,
        max
      }
    ];
  });

  async function load(silent = false) {
    const orgId = currentOrg?.id;
    if (!orgId) return;
    if (!silent) loading = true;
    error = null;
    try {
      data = await host.api<OverviewData>(`/overview?orgId=${encodeURIComponent(orgId)}`);
      const hasRunning = data.recentRuns.some((r) => r.status === 'running');
      if (hasRunning && !pollTimer) {
        pollTimer = setInterval(() => void load(true), 5000);
      } else if (!hasRunning && pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    } catch (e) {
      error = e instanceof Error ? e.message : 'Kon overzicht niet laden';
    } finally {
      loading = false;
    }
  }

  $effect(() => {
    if (currentOrg?.id) void load();
  });

  onDestroy(() => {
    if (pollTimer) clearInterval(pollTimer);
  });

  async function backupAll() {
    if (!currentOrg?.id) return;
    busy = 'all';
    try {
      await host.api('/overview/backup-all', { method: 'POST', json: { orgId: currentOrg.id } });
      host.toast('Backups gestart voor alle apps met volumes', 'success');
      await load(true);
    } catch (e) {
      host.toast(e instanceof Error ? e.message : 'Backup starten mislukt', 'error');
    } finally {
      busy = null;
    }
  }

  async function backupOne(deploymentId: string) {
    busy = deploymentId;
    try {
      await host.api(`/deployments/${deploymentId}/backup`, { method: 'POST', json: {} });
      host.toast('Volume-backup gestart', 'success');
      await load(true);
    } catch (e) {
      host.toast(e instanceof Error ? e.message : 'Backup starten mislukt', 'error');
    } finally {
      busy = null;
    }
  }

  async function restoreRun(run: BackupRun) {
    const ok = await host.confirm({
      title: `Backup terugzetten naar ${run.pvc_name}?`,
      body: 'Alle huidige bestanden in dit volume worden overschreven met deze backup. Herstart de app daarna indien nodig.',
      confirmLabel: 'Terugzetten',
      danger: true
    });
    if (!ok) return;
    busy = run.id;
    try {
      await host.api(`/runs/${run.id}/restore`, { method: 'POST' });
      host.toast('Restore-job gestart', 'success');
      await load(true);
    } catch (e) {
      host.toast(e instanceof Error ? e.message : 'Restore mislukt', 'error');
    } finally {
      busy = null;
    }
  }

  async function deleteRun(run: BackupRun) {
    const ok = await host.confirm({
      title: 'Backup verwijderen?',
      body: `Verwijdert ${run.pvc_name} backup uit Backblaze B2 / S3.`,
      confirmLabel: 'Verwijderen',
      danger: true
    });
    if (!ok) return;
    busy = run.id;
    try {
      await host.api(`/runs/${run.id}`, { method: 'DELETE' });
      host.toast('Backup verwijderd', 'success');
      await load(true);
    } catch (e) {
      host.toast(e instanceof Error ? e.message : 'Verwijderen mislukt', 'error');
    } finally {
      busy = null;
    }
  }

  function depName(id: string): string {
    return data?.deployments.find((d) => d.deploymentId === id)?.name ?? id.slice(0, 8);
  }
</script>

<Page>
  <PageHeader title="Volume Backups">
    {#snippet icon()}
      <IconTile tone="accent"><Icon name="drive" size={18} /></IconTile>
    {/snippet}
    {#snippet meta()}
      {#if data?.storageConfigured && data.bucket}
        <span>{data.bucket}/{data.prefix}</span>
      {/if}
    {/snippet}
    {#snippet actions()}
      <Button variant="ghost" onclick={() => load()} disabled={loading}>
        <Icon name="refresh" size={14} /> Vernieuwen
      </Button>
      <Button
        variant="primary"
        onclick={backupAll}
        disabled={busy !== null || !data?.storageConfigured || !data?.deployments.length}
      >
        <Icon name="archive" size={14} /> {busy === 'all' ? 'Starten...' : 'Backup alles'}
      </Button>
    {/snippet}
  </PageHeader>

  <Stack gap="lg">
    {#if error}
      <Alert tone="error" title="Fout bij laden">{error}</Alert>
    {/if}

    {#if loading && !data}
      <div class="vb-center"><Spinner /></div>
    {:else if data}
      {#if !data.storageConfigured}
        <Alert tone="warning" title="Backup-opslag niet geconfigureerd">
          Stel je Backblaze B2 / S3-bucket in onder <strong>Instance admin → Configuration → Volume Backup Storage</strong>.
        </Alert>
      {:else if data.usage}
        <SectionCard
          title="Bucket-gebruik"
          description="Totaal gebruik in je Backblaze B2 / S3-bucket afgezet tegen je ingestelde limiet ({formatBytes(data.quotaBytes)})."
        >
          {#if data.usage.totalBytes / data.quotaBytes >= 0.85}
            <Alert tone="warning" title="Bijna op je opslaglimiet">
              Je gebruikt {Math.round((data.usage.totalBytes / data.quotaBytes) * 100)}% van {formatBytes(data.quotaBytes)}. Verwijder oude backups of verlaag je retentie.
            </Alert>
          {/if}
          <CapacityList
            items={capacityItems}
            format={(v) => formatBytes(v)}
            label="Bucket opslaggebruik"
            warning={0.8}
            error={0.9}
          />
        </SectionCard>
      {/if}

      <SectionCard title="Apps met PVC-volumes">
        {#if !data.deployments.length}
          <EmptyState
            title="Geen apps met volumes"
            description="Apps met een persistent volume (PVC) verschijnen hier automatisch."
          />
        {:else}
          <List inset={false} label="Apps met volumes">
            {#each data.deployments as dep (dep.deploymentId)}
              <ListRow
                flush
                title={dep.name}
                subtitle={`${dep.projectName} · ${dep.volumes.map((v) => `${v.mountPath} (${v.size})`).join(', ')}`}
              >
                {#snippet leading()}
                  <IconTile><Icon name="drive" size={15} /></IconTile>
                {/snippet}
                {#snippet titleSuffix()}
                  {#if dep.schedule?.enabled}
                    <Badge tone="positive">Elke {dep.schedule.interval_hours}u</Badge>
                  {:else}
                    <Badge tone="neutral">Handmatig</Badge>
                  {/if}
                {/snippet}
                {#snippet trailing()}
                  {#if dep.lastBackup}
                    <Badge tone={toneFor(dep.lastBackup.status)}>{dep.lastBackup.status}</Badge>
                    <RelativeTime date={dep.lastBackup.started_at} />
                  {:else}
                    <Badge tone="neutral">Nog nooit</Badge>
                  {/if}
                {/snippet}
                {#snippet actions()}
                  <Button
                    size="sm"
                    variant="secondary"
                    onclick={() => backupOne(dep.deploymentId)}
                    disabled={busy !== null || !data.storageConfigured}
                  >
                    {busy === dep.deploymentId ? 'Bezig...' : 'Backup nu'}
                  </Button>
                {/snippet}
              </ListRow>
            {/each}
          </List>
        {/if}
      </SectionCard>

      <SectionCard title="Recente backups & restores">
        {#if !data.recentRuns.length}
          <EmptyState title="Nog geen backups" description="Klik op 'Backup nu' om je eerste volume-backup te maken." />
        {:else}
          <List inset={false} label="Recente backups">
            {#each data.recentRuns as run (run.id)}
              <ListRow
                flush
                title={`${depName(run.deployment_id)} · ${run.pvc_name}`}
                subtitle={run.error ? run.error : `${run.action === 'backup' ? 'Backup' : 'Restore'} · ${formatBytes(run.size_bytes)}`}
              >
                {#snippet leading()}
                  <IconTile>
                    <Icon name={run.action === 'restore' ? 'restore' : 'archive'} size={15} />
                  </IconTile>
                {/snippet}
                {#snippet titleSuffix()}
                  <Badge tone={toneFor(run.status)}>{run.status}</Badge>
                {/snippet}
                {#snippet trailing()}
                  <RelativeTime date={run.started_at} />
                {/snippet}
                {#snippet actions()}
                  {#if run.action === 'backup' && run.status === 'succeeded'}
                    <Button size="sm" variant="ghost" onclick={() => restoreRun(run)} disabled={busy !== null}>
                      Restore
                    </Button>
                  {/if}
                  <Button size="sm" variant="ghost" onclick={() => deleteRun(run)} disabled={busy !== null}>
                    Verwijder
                  </Button>
                {/snippet}
              </ListRow>
            {/each}
          </List>
        {/if}
      </SectionCard>
    {/if}
  </Stack>
</Page>

<style>
  .vb-center {
    display: flex;
    justify-content: center;
    padding: 3rem;
  }
</style>
