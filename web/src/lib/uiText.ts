// 组件文案与可访问性角色的单一事实来源：组件渲染、vitest 断言与
// desktop/scripts/p3-smoke.mjs（发布冒烟）三方共享。这里的键被发布冒烟
// 脚本按选择器消费，改名或改值前先同步 uiText.json 与 p3-smoke.mjs 的用法。
import uiText from './uiText.json';

export interface LoginLabels {
  readonly phone: string;
  readonly password: string;
  readonly submit: string;
  readonly passwordTab: string;
  readonly qrTab: string;
  readonly qrRefresh: string;
}

export interface UpdateLabels {
  readonly title: string;
  readonly action: string;
  readonly checking: string;
  readonly upToDate: string;
  readonly error: string;
  readonly dismiss: string;
  readonly cancelDownload: string;
  readonly openReleasePage: string;
  readonly checkManual: string;
  readonly showNotes: string;
  readonly hideNotes: string;
}

export const loginLabels: LoginLabels = uiText.loginLabels;
export const recheckLabel: string = uiText.recheckLabel;
export const startStudyLabel: string = uiText.startStudyLabel;
export const configSavedMessage: string = uiText.configSavedMessage;
export const expiredTaskMessage: string = uiText.expiredTaskMessage;
export const logRole: string = uiText.logRole;
export const updateLabels: UpdateLabels = uiText.updateLabels;
