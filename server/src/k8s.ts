import * as https from 'node:https';
import * as http from 'node:http';
import type { S3Config } from './s3';

export type KubeConfigLike = {
  getCurrentCluster(): { server: string } | null;
  applyToHTTPSOptions?(opts: https.RequestOptions): Promise<void> | void;
};

type K8sJobStatus = {
  succeeded?: number;
  failed?: number;
  conditions?: Array<{ type: string; status: string; message?: string }>;
};

async function kubeRequest<T = unknown>(
  kc: KubeConfigLike,
  method: string,
  path: string,
  body?: unknown
): Promise<{ status: number; data: T }> {
  const cluster = kc.getCurrentCluster();
  if (!cluster?.server) throw new Error('Kubernetes cluster is not configured');

  const url = new URL(path, cluster.server.replace(/\/+$/, '') + '/');
  const payload = body !== undefined ? JSON.stringify(body) : undefined;
  const opts: https.RequestOptions = {
    method,
    hostname: url.hostname,
    port: url.port || (url.protocol === 'https:' ? 443 : 80),
    path: url.pathname + url.search,
    headers: {
      Accept: 'application/json',
      ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {})
    }
  };

  if (kc.applyToHTTPSOptions) {
    await kc.applyToHTTPSOptions(opts);
  }

  return new Promise((resolve, reject) => {
    const transport = url.protocol === 'https:' ? https : http;
    const req = transport.request(opts, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let data: unknown = raw;
        try {
          data = raw ? JSON.parse(raw) : {};
        } catch {}
        resolve({ status: res.statusCode ?? 0, data: data as T });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export async function createVolumeJob(
  kc: KubeConfigLike,
  input: {
    namespace: string;
    jobName: string;
    pvcName: string;
    action: 'backup' | 'restore';
    s3: S3Config;
    s3Key: string;
  }
): Promise<void> {
  const remoteTarget = `b2:${input.s3.bucket}/${input.s3Key}`;
  const script =
    input.action === 'backup'
      ? `set -e; tar -czf - -C /data . | rclone rcat ${shellQuote(remoteTarget)}`
      : `set -e; find /data -mindepth 1 -maxdepth 1 -exec rm -rf {} +; rclone cat ${shellQuote(remoteTarget)} | tar -xzf - -C /data`;

  const job = {
    apiVersion: 'batch/v1',
    kind: 'Job',
    metadata: {
      name: input.jobName,
      namespace: input.namespace,
      labels: {
        'app.kubernetes.io/managed-by': 'orchard-volume-backups',
        'volume-backups.orchard.my/action': input.action
      }
    },
    spec: {
      backoffLimit: 0,
      ttlSecondsAfterFinished: 300,
      activeDeadlineSeconds: 1800,
      template: {
        spec: {
          restartPolicy: 'Never',
          containers: [
            {
              name: 'rclone',
              image: 'rclone/rclone:latest',
              command: ['/bin/sh', '-c', script],
              env: [
                { name: 'RCLONE_CONFIG_B2_TYPE', value: 's3' },
                { name: 'RCLONE_CONFIG_B2_PROVIDER', value: 'Other' },
                { name: 'RCLONE_CONFIG_B2_ENDPOINT', value: input.s3.endpoint },
                { name: 'RCLONE_CONFIG_B2_REGION', value: input.s3.region || 'auto' },
                { name: 'RCLONE_CONFIG_B2_ACCESS_KEY_ID', value: input.s3.accessKeyId },
                { name: 'RCLONE_CONFIG_B2_SECRET_ACCESS_KEY', value: input.s3.secretAccessKey },
                { name: 'RCLONE_CONFIG_B2_FORCE_PATH_STYLE', value: 'true' }
              ],
              volumeMounts: [
                {
                  name: 'target-vol',
                  mountPath: '/data',
                  readOnly: input.action === 'backup'
                }
              ],
              resources: {
                requests: { cpu: '50m', memory: '128Mi' },
                limits: { cpu: '500m', memory: '512Mi' }
              }
            }
          ],
          volumes: [
            {
              name: 'target-vol',
              persistentVolumeClaim: {
                claimName: input.pvcName,
                readOnly: input.action === 'backup'
              }
            }
          ]
        }
      }
    }
  };

  const res = await kubeRequest<{ message?: string }>(
    kc,
    'POST',
    `/apis/batch/v1/namespaces/${encodeURIComponent(input.namespace)}/jobs`,
    job
  );
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`Failed to create K8s Job (${res.status}): ${res.data?.message || JSON.stringify(res.data)}`);
  }
}

export async function getJobState(
  kc: KubeConfigLike,
  namespace: string,
  jobName: string
): Promise<'running' | 'succeeded' | { failed: string }> {
  const res = await kubeRequest<{ status?: K8sJobStatus }>(
    kc,
    'GET',
    `/apis/batch/v1/namespaces/${encodeURIComponent(namespace)}/jobs/${encodeURIComponent(jobName)}`
  );
  if (res.status === 404) return { failed: 'Kubernetes Job disappeared before completing' };
  if (res.status < 200 || res.status >= 300) return 'running';

  const st = res.data?.status;
  if ((st?.succeeded ?? 0) > 0) return 'succeeded';
  if ((st?.failed ?? 0) > 0) {
    const cond = st?.conditions?.find((c) => c.type === 'Failed');
    return { failed: cond?.message || 'Backup job failed' };
  }
  return 'running';
}
