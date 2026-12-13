import {
  Activity,
  CpuAi,
  CircuitBoard,
  Cog,
  Server,
  Plug,
  RefreshCw,
  Settings,
} from 'lucide-react';

export const navigationGroups = [
  { links: [{ id: 'overview', label: 'Overview', icon: Activity }] },
  {
    label: 'Run',
    links: [
      { id: 'models', label: 'Models', icon: CpuAi },
      { id: 'engines', label: 'Engines', icon: Cog },
      { id: 'deployments', label: 'Deployments', icon: Server },
      { id: 'connections', label: 'Connections', icon: Plug },
    ],
  },
  {
    label: 'Operate',
    links: [
      { id: 'events', label: 'Events', icon: RefreshCw },
      { id: 'hardware', label: 'Hardware', icon: CircuitBoard },
      { id: 'settings', label: 'Settings', icon: Settings },
    ],
  },
];
export const navigation = navigationGroups.flatMap((group) => group.links);
