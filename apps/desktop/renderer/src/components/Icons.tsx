import type { ReactNode } from "react";

export interface IconProps {
  readonly size?: number | undefined;
  readonly className?: string | undefined;
}

interface IconShellProps extends IconProps {
  readonly children: ReactNode;
  readonly strokeWidth?: number;
}

function IconShell({ size = 16, className, children, strokeWidth = 1.75 }: IconShellProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      className={className}
    >
      {children}
    </svg>
  );
}

/** 品牌标志：六边形枢核 + 轨道节点。 */
export function LogoMark({ size = 24, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 32 32"
      fill="none"
      aria-hidden="true"
      focusable="false"
      className={className}
    >
      <path
        d="M16 3.4 27 9.75v12.5L16 28.6 5 22.25V9.75L16 3.4Z"
        stroke="currentColor"
        strokeWidth="1.9"
        strokeLinejoin="round"
      />
      <path
        d="M16 9.6 21.5 12.8v6.4L16 22.4l-5.5-3.2v-6.4L16 9.6Z"
        fill="currentColor"
        opacity="0.16"
      />
      <circle cx="16" cy="16" r="2.7" fill="currentColor" />
      <circle cx="26.2" cy="10.2" r="1.8" fill="var(--accent)" />
    </svg>
  );
}

export function PlusIcon(props: IconProps) {
  return (
    <IconShell {...props}>
      <path d="M12 5v14" />
      <path d="M5 12h14" />
    </IconShell>
  );
}

export function LockIcon(props: IconProps) {
  return (
    <IconShell {...props}>
      <rect x="5" y="11" width="14" height="10" rx="2" />
      <path d="M8 11V8a4 4 0 0 1 8 0v3" />
    </IconShell>
  );
}

export function ChevronDownIcon(props: IconProps) {
  return (
    <IconShell {...props}>
      <path d="m6 9 6 6 6-6" />
    </IconShell>
  );
}

export function ChevronRightIcon(props: IconProps) {
  return (
    <IconShell {...props}>
      <path d="m9 6 6 6-6 6" />
    </IconShell>
  );
}

export function ArrowUpIcon(props: IconProps) {
  return (
    <IconShell {...props}>
      <path d="M12 19V5" />
      <path d="m5 12 7-7 7 7" />
    </IconShell>
  );
}

export function ArrowDownIcon(props: IconProps) {
  return (
    <IconShell {...props}>
      <path d="M12 5v14" />
      <path d="m5 12 7 7 7-7" />
    </IconShell>
  );
}

export function StopIcon(props: IconProps) {
  const { size = 16, className } = props;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
      focusable="false"
      className={className}
    >
      <rect x="6" y="6" width="12" height="12" rx="2.2" />
    </svg>
  );
}

export function CopyIcon(props: IconProps) {
  return (
    <IconShell {...props}>
      <rect x="9" y="9" width="12" height="12" rx="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </IconShell>
  );
}

export function CheckIcon(props: IconProps) {
  return (
    <IconShell {...props}>
      <path d="M20 6 9 17l-5-5" />
    </IconShell>
  );
}

export function XIcon(props: IconProps) {
  return (
    <IconShell {...props}>
      <path d="M18 6 6 18" />
      <path d="m6 6 12 12" />
    </IconShell>
  );
}

export function RefreshIcon(props: IconProps) {
  return (
    <IconShell {...props}>
      <path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8" />
      <path d="M21 3v5h-5" />
      <path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16" />
      <path d="M8 16H3v5" />
    </IconShell>
  );
}

export function WrenchIcon(props: IconProps) {
  return (
    <IconShell {...props}>
      <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76Z" />
    </IconShell>
  );
}

export function SparklesIcon(props: IconProps) {
  return (
    <IconShell {...props}>
      <path d="m12 3 1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3Z" />
      <path d="m19 15 .9 2.1L22 18l-2.1.9L19 21l-.9-2.1L16 18l2.1-.9L19 15Z" />
    </IconShell>
  );
}

export function AlertTriangleIcon(props: IconProps) {
  return (
    <IconShell {...props}>
      <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z" />
      <path d="M12 9v4" />
      <path d="M12 17h.01" />
    </IconShell>
  );
}

export function AlertCircleIcon(props: IconProps) {
  return (
    <IconShell {...props}>
      <circle cx="12" cy="12" r="10" />
      <path d="M12 8v4" />
      <path d="M12 16h.01" />
    </IconShell>
  );
}

export function InfoIcon(props: IconProps) {
  return (
    <IconShell {...props}>
      <circle cx="12" cy="12" r="10" />
      <path d="M12 16v-4" />
      <path d="M12 8h.01" />
    </IconShell>
  );
}

export function CircleSlashIcon(props: IconProps) {
  return (
    <IconShell {...props}>
      <circle cx="12" cy="12" r="10" />
      <path d="m4.9 4.9 14.2 14.2" />
    </IconShell>
  );
}

export function SunIcon(props: IconProps) {
  return (
    <IconShell {...props}>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2" />
      <path d="M12 20v2" />
      <path d="m4.93 4.93 1.41 1.41" />
      <path d="m17.66 17.66 1.41 1.41" />
      <path d="M2 12h2" />
      <path d="M20 12h2" />
      <path d="m6.34 17.66-1.41 1.41" />
      <path d="m19.07 4.93-1.41 1.41" />
    </IconShell>
  );
}

export function MoonIcon(props: IconProps) {
  return (
    <IconShell {...props}>
      <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79Z" />
    </IconShell>
  );
}

export function MonitorIcon(props: IconProps) {
  return (
    <IconShell {...props}>
      <rect x="2" y="3" width="20" height="14" rx="2" />
      <path d="M8 21h8" />
      <path d="M12 17v4" />
    </IconShell>
  );
}

export function PencilIcon(props: IconProps) {
  return (
    <IconShell {...props}>
      <path d="M12 20h9" />
      <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" />
    </IconShell>
  );
}

export function FolderIcon(props: IconProps) {
  return (
    <IconShell {...props}>
      <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
    </IconShell>
  );
}

export function CpuIcon(props: IconProps) {
  return (
    <IconShell {...props}>
      <rect x="4" y="4" width="16" height="16" rx="2" />
      <rect x="9" y="9" width="6" height="6" />
      <path d="M9 2v2" />
      <path d="M15 2v2" />
      <path d="M9 20v2" />
      <path d="M15 20v2" />
      <path d="M2 9h2" />
      <path d="M2 15h2" />
      <path d="M20 9h2" />
      <path d="M20 15h2" />
    </IconShell>
  );
}

export function GaugeIcon(props: IconProps) {
  return (
    <IconShell {...props}>
      <path d="m12 14 4-4" />
      <path d="M3.34 19a10 10 0 1 1 17.32 0" />
    </IconShell>
  );
}

export function ShieldIcon(props: IconProps) {
  return (
    <IconShell {...props}>
      <path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1Z" />
    </IconShell>
  );
}

export function LayersIcon(props: IconProps) {
  return (
    <IconShell {...props}>
      <path d="M12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z" />
      <path d="m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65" />
      <path d="m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65" />
    </IconShell>
  );
}

export function MessageSquareIcon(props: IconProps) {
  return (
    <IconShell {...props}>
      <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2Z" />
    </IconShell>
  );
}

export function ServerIcon(props: IconProps) {
  return (
    <IconShell {...props}>
      <rect x="2" y="3" width="20" height="8" rx="2" />
      <rect x="2" y="13" width="20" height="8" rx="2" />
      <path d="M6 7h.01" />
      <path d="M6 17h.01" />
    </IconShell>
  );
}

export function ShellSearchIcon(props: IconProps) {
  return <IconShell {...props}><circle cx="10.5" cy="10.5" r="7" /><path d="m16 16 5 5" /></IconShell>;
}

export function ShellPanelIcon(props: IconProps) {
  return <IconShell {...props}><rect x="2.5" y="4" width="19" height="16" rx="3" /><path d="M9 4v16m-4-10h1m-1 4h1" /></IconShell>;
}

export function ShellTeamIcon(props: IconProps) {
  return (
    <IconShell {...props}>
      <circle cx="9" cy="8" r="3.5" />
      <path d="M2.5 20v-1a5 5 0 0 1 5-5h3a5 5 0 0 1 5 5v1m.5-15a3 3 0 0 1 0 6m2 3.5a5 5 0 0 1 3.5 4.8V20" />
    </IconShell>
  );
}

export function ShellPinIcon(props: IconProps) {
  return <IconShell {...props}><path d="m14 3 7 7-2 1-4 4v4L5 9h4l4-4zM10 14l-7 7" /></IconShell>;
}

export function ShellMissionIcon(props: IconProps) {
  return (
    <IconShell {...props}>
      <path d="M13 3a9 9 0 1 0 8 8M12 7a5 5 0 1 0 5 5m-5 0 5-5V4l3-2v3h3l-3 3h-3" />
    </IconShell>
  );
}

export function ShellEvolutionIcon(props: IconProps) {
  return (
    <IconShell {...props}>
      <path d="M5 3c0 10 14 8 14 18M19 3c0 10-14 8-14 18M6 6h12M6 18h12M9 9h6m-6 6h6" />
    </IconShell>
  );
}

export function ShellSettingsIcon(props: IconProps) {
  return (
    <IconShell {...props}>
      <path d="M3 6h8m4 0h6M3 12h3m4 0h11M3 18h11m4 0h3" />
      <circle cx="13" cy="6" r="2" /><circle cx="8" cy="12" r="2" /><circle cx="16" cy="18" r="2" />
    </IconShell>
  );
}

export function ShellPackIcon(props: IconProps) {
  return <IconShell {...props}><path d="m12 2 9 5v10l-9 5-9-5V7zm0 20V12l9-5M3 7l9 5m-4.5-7.5 9 5V13" /></IconShell>;
}

export function ShellDeskIcon(props: IconProps) {
  return (
    <IconShell {...props}>
      <rect x="3" y="4" width="18" height="16" rx="3" />
      <path d="M6.5 15.5h3l1.6-4.5 2.1 7 1.6-2.5h2.7" />
    </IconShell>
  );
}
