# Volume Backups (Orchard Graft)

An [Orchard](https://docs.orchard.hackclub.com) graft for backing up and restoring app PVC volumes to Backblaze B2 or any S3-compatible bucket.

## Features

- **Sidebar overview (`/volume-backups`)**: Total bucket storage usage meter (e.g. against Backblaze B2's 10 GB free tier), all deployments with PVC volumes, **Backup all**, and recent backup/restore history.
- **Per-app `Backups` tab**: Manual backup per volume, scheduled automatic backups with configurable interval & retention, and one-click restore/delete.
- **Zero extra cluster setup**: Streams `tar.gz` archives directly from PVC mounts to S3 via short-lived `rclone/rclone` Kubernetes Jobs.

## Configuration

Configure under **Instance admin → Configuration → Volume Backup Storage (Backblaze B2 / S3)**, or via Orchard's `BACKUP_R2_*` environment variables:

- `endpoint` (`BACKUP_R2_ENDPOINT`)
- `bucket` (`BACKUP_R2_BUCKET`)
- `region` (`BACKUP_R2_REGION`, default `auto`)
- `accessKeyId` (`BACKUP_R2_ACCESS_KEY_ID`)
- `secretAccessKey` (`BACKUP_R2_SECRET_ACCESS_KEY`)
- `prefix` (default `volume-backups`)
- `quotaGb` (default `10`)

## Build & Pack

```bash
pnpm install
pnpm exec graft keygen keys/graft.pem
pnpm exec graft pack --key keys/graft.pem
```

## Install on Orchard

Add the signing public key to `graftSettings.keys` in `/etc/orchard/values.yaml`, then run:

```bash
sudo orchardctl graft add /path/to/volume-backups-0.2.2.graft --apply
```
