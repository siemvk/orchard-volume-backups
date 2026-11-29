import { mount, unmount } from 'svelte';
import { defineGraft } from '@orchardlabs/graft-sdk/client';
import Overview from './Overview.svelte';
import DeploymentTab from './DeploymentTab.svelte';

export default defineGraft({
  slots: {
    'nav.primary': [
      {
        id: 'overview',
        label: 'Volume Backups',
        href: '/volume-backups',
        icon: 'hard-drive',
        order: 65
      }
    ],
    'deployment.tabs': [
      {
        id: 'volume-backups',
        label: 'Backups',
        order: 65,
        mount: (target, props, host) => {
          const app = mount(DeploymentTab, { target, props: { ...props, host } });
          return () => unmount(app);
        }
      }
    ]
  },
  screens: {
    overview: (target, _props, host) => {
      const app = mount(Overview, { target, props: { host } });
      return () => unmount(app);
    }
  }
});
