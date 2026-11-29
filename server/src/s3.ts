import { createHash, createHmac } from 'node:crypto';

export type S3Config = {
  endpoint: string;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  prefix: string;
};

export type BucketUsage = {
  totalBytes: number;
  totalObjects: number;
  volumeBytes: number;
  volumeObjects: number;
  otherBytes: number;
  otherObjects: number;
};

const sha256Hex = (data: string) => createHash('sha256').update(data).digest('hex');
const hmac = (key: Buffer | string, data: string) => createHmac('sha256', key).update(data).digest();

function encodePath(key: string): string {
  return key
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

function rfc3986(str: string): string {
  return encodeURIComponent(str).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

async function s3Request(
  cfg: S3Config,
  method: 'GET' | 'HEAD' | 'DELETE',
  key: string,
  query: Record<string, string> = {}
): Promise<Response> {
  const base = cfg.endpoint.replace(/\/+$/, '');
  const pathPart = key ? `/${encodeURIComponent(cfg.bucket)}/${encodePath(key)}` : `/${encodeURIComponent(cfg.bucket)}`;
  const sortedEntries = Object.entries(query).sort(([a], [b]) => a.localeCompare(b));
  const canonicalQuery = sortedEntries.map(([k, v]) => `${rfc3986(k)}=${rfc3986(v)}`).join('&');
  const url = new URL(`${base}${pathPart}${canonicalQuery ? `?${canonicalQuery}` : ''}`);

  const region = cfg.region || 'us-east-1';
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = sha256Hex('');

  const canonicalHeaders =
    `host:${url.host}\n` +
    `x-amz-content-sha256:${payloadHash}\n` +
    `x-amz-date:${amzDate}\n`;
  const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';
  const canonicalRequest = [method, url.pathname, canonicalQuery, canonicalHeaders, signedHeaders, payloadHash].join('\n');

  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
  const kDate = hmac(`AWS4${cfg.secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, 's3');
  const kSigning = hmac(kService, 'aws4_request');
  const signature = createHmac('sha256', kSigning).update(stringToSign).digest('hex');

  return fetch(url.toString(), {
    method,
    headers: {
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
      Authorization: `AWS4-HMAC-SHA256 Credential=${cfg.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
    }
  });
}

export async function s3ObjectSize(cfg: S3Config, key: string): Promise<number | null> {
  const res = await s3Request(cfg, 'HEAD', key);
  if (!res.ok) return null;
  const len = Number(res.headers.get('content-length'));
  return Number.isFinite(len) ? len : null;
}

export async function s3DeleteObject(cfg: S3Config, key: string): Promise<void> {
  const res = await s3Request(cfg, 'DELETE', key);
  if (!res.ok && res.status !== 404) {
    throw new Error(`S3 delete failed (${res.status})`);
  }
}

function unescapeXml(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

export async function s3BucketUsage(cfg: S3Config): Promise<BucketUsage> {
  const volPrefix = cfg.prefix ? `${cfg.prefix}/` : '';
  let totalBytes = 0;
  let totalObjects = 0;
  let volumeBytes = 0;
  let volumeObjects = 0;
  let continuationToken: string | undefined;

  for (let page = 0; page < 10; page++) {
    const query: Record<string, string> = { 'list-type': '2', 'max-keys': '1000' };
    if (continuationToken) query['continuation-token'] = continuationToken;
    const res = await s3Request(cfg, 'GET', '', query);
    if (!res.ok) throw new Error(`S3 list failed (${res.status})`);
    const xml = await res.text();

    const itemRe = /<Contents>([\s\S]*?)<\/Contents>/g;
    let m: RegExpExecArray | null;
    while ((m = itemRe.exec(xml)) !== null) {
      const block = m[1];
      const keyMatch = /<Key>([\s\S]*?)<\/Key>/.exec(block);
      const sizeMatch = /<Size>(\d+)<\/Size>/.exec(block);
      if (!keyMatch || !sizeMatch) continue;
      const key = unescapeXml(keyMatch[1]);
      const size = Number(sizeMatch[1]) || 0;
      totalBytes += size;
      totalObjects += 1;
      if (volPrefix && key.startsWith(volPrefix)) {
        volumeBytes += size;
        volumeObjects += 1;
      }
    }

    const truncated = /<IsTruncated>true<\/IsTruncated>/.test(xml);
    const nextToken = /<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml);
    if (!truncated || !nextToken) break;
    continuationToken = unescapeXml(nextToken[1]);
  }

  return {
    totalBytes,
    totalObjects,
    volumeBytes,
    volumeObjects,
    otherBytes: Math.max(0, totalBytes - volumeBytes),
    otherObjects: Math.max(0, totalObjects - volumeObjects)
  };
}
