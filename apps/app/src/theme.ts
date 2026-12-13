import type { TaskState } from '@personal-assistant/shared';
export const DESKTOP_BREAKPOINT = 860;
export const colors = {
  bg: '#F7F7F5',
  surface: '#FFFFFF',
  surfaceAlt: '#F0F0EC',
  border: '#E4E4DF',
  borderStrong: '#CFCFC7',
  text: '#161614',
  textSecondary: '#4F4F4A',
  textMuted: '#787871',
  primary: '#18181B',
  primaryText: '#FFFFFF',
  danger: '#B91C1C',
  dangerBg: '#FEF2F2',
  success: '#15803D',
  successBg: '#F0FDF4',
  warning: '#B45309',
  warningBg: '#FFFBEB',
  info: '#1D4ED8',
  infoBg: '#EFF6FF',
  userBubble: '#18181B',
  userBubbleText: '#FFFFFF',
  assistantBubble: '#FFFFFF',
  reminderBg: '#FEFCE8',
  reminderBorder: '#FDE047',
} as const;
export const spacing = { xs: 4, sm: 8, md: 12, lg: 16, xl: 24 } as const;
export const radii = { sm: 8, md: 12, lg: 16, full: 999 } as const;
export const stateColors: Record<TaskState, { bg: string; text: string; dot: string }> = {
  planning: { bg: '#EFF6FF', text: '#1D4ED8', dot: '#2563EB' },
  running: { bg: '#EEF2FF', text: '#4338CA', dot: '#4F46E5' },
  waiting_for_you: { bg: '#FFFBEB', text: '#B45309', dot: '#D97706' },
  done: { bg: '#F0FDF4', text: '#15803D', dot: '#16A34A' },
  blocked: { bg: '#FEF2F2', text: '#B91C1C', dot: '#DC2626' },
};
