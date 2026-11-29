<script lang="ts">
  import { onDestroy } from 'svelte';
  import type { DeploymentProps, HostApi } from '@orchardlabs/graft-sdk/client';
  import Icon from './Icon.svelte';
  import {
    Alert,
    Badge,
    Button,
    EmptyState,
    Field,
    FieldGrid,
    FormActions,
    IconTile,
    Input,
    List,
    ListRow,
    RelativeTime,
    SectionCard,
    Select,
    Spinner,
    Stack,
    ToggleRow
  } from '@orchardlabs/graft-ui';

  let { deploymentId, host }: DeploymentProps & { host: HostApi } = $props();

  type BackupRun = {
    id: string;
    volume_name: string;
    pvc_name: string;
    action: 'backup' | 'restore';
    status: 'running' | 'succeeded' | 'failed';
    size_bytes: number | null;
    error: string | null;
    started_at: string;
  };

  type DeploymentData = {
    storageConfigured: boolean;
    bucket: string | null;
    volumes: Array<{ id: string; name: string; mountPath: string; pvcName: string; size: string }>;
    schedule: { enabled: boolean; interval_hours: number; keep_last: number };
    runs: BackupRun[];
  };

  let data = $state<DeploymentData | null>(null);
  let loading = $state(true);
  let busy = $state<string | null>(null);
  let enabled = $state(false);
  let intervalHours = $state('24');
  let keepLast = $state(7);
  let pollTimer: ReturnType<typeof setInterval> | null = null;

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

  async function load(silent = false) {
    if (!silent) loading = true;
    try {
      const res = await host.api<DeploymentData>(`/deployments/${deploymentId}`);
      data = res;
      if (!silent) {
        enabled = res.schedule.enabled;
        intervalHours = String(res.schedule.interval_hours);
        keepLast = res.schedule.keep_last;
      }
      const hasRunning = res.runs.some((r) => r.status === 'running');
      if (hasRunning && !pollTimer) {
        pollTimer = setInterval(() => void load(true), 5000);
      } else if (!hasRunning && pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    } catch (e) {
      host.toast(e instanceof Error ? e.message : 'Kon backups niet laden', 'error');
    } finally {
      loading = false;
    }
  }

  $effect(() => {
    if (deploymentId) void load();
  });

  onDestroy(() => {
    if (pollTimer) clearInterval(pollTimer);
  });

  async function triggerBackup(volumeName?: string) {
    busy = volumeName ?? 'all';
    try {
      await host.api(`/deployments/${deploymentId}/backup`, {
        method: 'POST',
        json: volumeName ? { volumeName } : {}
      });
      host.toast('Backup gestart', 'success');
      await load(true);
    } catch (e) {
      host.toast(e instanceof Error ? e.message : 'Backup starten mislukt', 'error');
    } finally {
      busy = null;
    }
  }

  async function saveSchedule() {
    busy = 'schedule';
    try {
      await host.api(`/deployments/${deploymentId}/schedule`, {
        method: 'PUT',
        json: { enabled, intervalHours: Number(intervalHours), keepLast: Number(keepLast) }
      });
      host.toast('Backup-schema opgeslagen', 'success');
      await load(true);
    } catch (e) {
      host.toast(e instanceof Error ? e.message : 'Opslaan mislukt', 'error');
    } finally {
      busy = null;
    }
  }

  async function restoreRun(run: BackupRun) {
    const ok = await host.confirm({
      title: `Backup terugzetten naar ${run.pvc_name}?`,
      body: 'Alle huidige bestanden in dit volume worden overschreven. Herstart de app daarna indien nodig.',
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
      body: 'Dit verwijdert de backup ook uit Backblaze B2 / S3.',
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
</script>

{#if loading && !data}
  <div class="vb-center"><Spinner /></div>
{:else if data}
  <Stack gap="lg">
    {#if !data.storageConfigured}
      <Alert tone="warning" title="Backup-opslag niet geconfigureerd">
        Configureer Backblaze B2 / S3 onder <strong>Instance admin → Configuration → Volume Backup Storage</strong>.
      </Alert>
    {/if}

    <SectionCard title="Volumes" description="Persistent volumes (PVC) gekoppeld aan deze app.">
      {#if !data.volumes.length}
        <EmptyState title="Geen PVC-volumes" description="Deze app heeft geen persistent volumes om te back-uppen." />
      {:else}
        <List inset={false} label="Volumes">
          {#each data.volumes as vol (vol.id)}
            <ListRow flush pinned title={vol.name} subtitle={`${vol.mountPath} · ${vol.pvcName} · ${vol.size}`}>
              {#snippet leading()}
                <IconTile><Icon name="drive" size={15} /></IconTile>
              {/snippet}
              {#snippet actions()}
                <Button
                  size="sm"
                  variant="secondary"
                  onclick={() => triggerBackup(vol.name)}
                  disabled={busy !== null || !data.storageConfigured}
                >
                  {busy === vol.name ? 'Bezig...' : 'Backup nu'}
                </Button>
              {/snippet}
            </ListRow>
          {/each}
        </List>
      {/if}
    </SectionCard>

    {#if data.volumes.length}
      <SectionCard title="Automatisch schema" description="Maak automatisch backups op een vast interval en ruim oudere backups op.">
        <Stack gap="md">
          <ToggleRow
            bind:checked={enabled}
            label="Automatische backups"
            hint="Draait op de achtergrond op het ingestelde interval"
          />
          <FieldGrid>
            <Field label="Interval">
              <Select bind:value={intervalHours}>
                <option value="6">Elke 6 uur</option>
                <option value="12">Elke 12 uur</option>
                <option value="24">Dagelijks (24 uur)</option>
                <option value="168">Wekelijks</option>
              </Select>
            </Field>
            <Field label="Retentie" hint="Aantal recente backups om te bewaren per volume">
              <Input type="number" min="1" max="100" bind:value={keepLast} />
            </Field>
          </FieldGrid>
          <FormActions>
            <Button variant="primary" onclick={saveSchedule} disabled={busy !== null}>
              {busy === 'schedule' ? 'Opslaan...' : 'Schema opslaan'}
            </Button>
          </FormActions>
        </Stack>
      </SectionCard>
    {/if}

    <SectionCard title="Backup-historie">
      {#if !data.runs.length}
        <EmptyState title="Nog geen backups" description="Start hierboven een handmatige backup of schakel een schema in." />
      {:else}
        <List inset={false} label="Backup-historie">
          {#each data.runs as run (run.id)}
            <ListRow
              flush
              title={run.volume_name}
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
  </Stack>
{/if}

<style>
  .vb-center {
    display: flex;
    justify-content: center;
    padding: 2rem;
  }
</style>
