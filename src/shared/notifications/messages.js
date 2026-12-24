'use strict';

// Worker-safe, require-free localization catalog for QuotaPulse notifications.
// Supports Bangla (bn), English (en), Traditional Chinese (zh-TW),
// Simplified Chinese (zh-CN), Japanese (ja), and Korean (ko).

const NOTIFICATION_LANGUAGES = Object.freeze([
  'auto',
  'en',
  'bn',
  'zh-TW',
  'zh-CN',
  'ja',
  'ko'
]);

const SUPPORTED_MESSAGE_LOCALES = Object.freeze([
  'en',
  'bn',
  'zh-TW',
  'zh-CN',
  'ja',
  'ko'
]);

const MESSAGE_CATALOG = Object.freeze({
  en: Object.freeze({
    badgeReset: 'Quota Reset',
    badgeWarning: 'Usage Warning',
    badgeExhausted: 'Quota Exhausted',
    badgePreReset: 'Reset Reminder',
    badgeBurnRate: 'Burn-Rate Alert',
    badgeTest: 'Test Alert',
    headlineReset: '{target} — {window} quota reset',
    headlineThreshold: '{target} — {window} reached {threshold}',
    headlineExhausted: '{target} — {window} quota exhausted',
    headlinePreReset: '{target} — {window} resets in {mins}',
    headlineBurnRate: '{target} — {window} burning fast (~{eta} left)',
    headlineTest: '{label} — Test notification',
    desktopResetTitle: '{target} quota reset',
    desktopThresholdTitle: '{target} quota at {used} used',
    desktopExhaustedTitle: '{target} quota exhausted',
    desktopPreResetTitle: '{target} resets in {mins}',
    desktopBurnRateTitle: '{target} burning quota fast',
    desktopTestTitle: '{label} — Test notification',
    leadReset: 'Quota has refreshed and is ready to use.',
    leadThreshold: 'Usage crossed the {threshold} warning threshold.',
    leadExhausted: 'Quota reached 100% used (0% left).',
    leadPreReset: '{window} window resets in {mins}.',
    leadBurnRate: 'At this pace, quota runs out in ~{eta} before reset.',
    leadTest: 'Your notifications are configured and delivering properly.',
    desktopResetBody: '{window} reset ({usage}).',
    desktopThresholdBody: '{window} crossed {threshold} ({usage}).',
    desktopExhaustedBody: '{window} reached 100% used (0% left).',
    desktopPreResetBody: '{window} resets in {mins}. {remainingNote}',
    desktopBurnRateBody: '{window} projected to run out in ~{eta}{ratePart} ({usage}{resetPart}).',
    remainingStillLeft: '{remaining} quota still left.',
    remainingExhausted: 'Currently exhausted (0% left).',
    emailSubjectReset: '[QuotaPulse] {target} {window} quota reset',
    emailSubjectThreshold: '[QuotaPulse] {target} {window} quota reached {threshold}',
    emailSubjectExhausted: '[QuotaPulse] {target} {window} quota exhausted',
    emailSubjectPreReset: '[QuotaPulse] {target} {window} resets in {mins}',
    emailSubjectBurnRate: '[QuotaPulse] {target} {window} burn-rate warning (~{eta} left)',
    emailSubjectTest: '[{label}] Test quota notification',
    labelProvider: 'Provider',
    labelAccount: 'Account',
    labelWindow: 'Window',
    labelThreshold: 'Threshold',
    labelUsage: 'Usage',
    labelBurnRate: 'Burn rate',
    labelProjectedExhaustion: 'Runs out in',
    labelResetsIn: 'Resets in',
    labelResetsAt: 'Resets at',
    labelNextReset: 'Next reset',
    labelDetectedAt: 'Detected at',
    labelSentAt: 'Sent at',
    wordUsed: 'used',
    wordLeft: 'left',
    wordRefreshed: 'Quota refreshed',
    footerNote: 'Sent automatically by QuotaPulse'
  }),

  bn: Object.freeze({
    badgeReset: 'কোটা রিসেট',
    badgeWarning: 'কোটা সতর্কতা',
    badgeExhausted: 'কোটা শেষ',
    badgePreReset: 'রিসেট রিমাইন্ডার',
    badgeBurnRate: 'দ্রুত খরচ সতর্কতা',
    badgeTest: 'টেস্ট অ্যালার্ট',
    headlineReset: '{target} — {window} কোটা রিসেট হয়েছে!',
    headlineThreshold: '{target} — {window} কোটা {threshold} পূর্ণ হয়েছে',
    headlineExhausted: '{target} — {window} কোটা শেষ হয়ে গেছে!',
    headlinePreReset: '{target} — {window} {mins} পর রিসেট হবে',
    headlineBurnRate: '{target} — {window} দ্রুত শেষ হচ্ছে (~{eta} বাকি)',
    headlineTest: '{label} — টেস্ট নোটিফিকেশন',
    desktopResetTitle: '{target} কোটা রিসেট হয়েছে',
    desktopThresholdTitle: '{target} কোটা {used} ব্যবহৃত',
    desktopExhaustedTitle: '{target} কোটা শেষ হয়ে গেছে',
    desktopPreResetTitle: '{target} {mins} পর রিসেট হবে',
    desktopBurnRateTitle: '{target} কোটা দ্রুত শেষ হচ্ছে',
    desktopTestTitle: '{label} — টেস্ট নোটিফিকেশন',
    leadReset: 'কোটা পুরোপুরি রিফ্রেশ হয়েছে — এখন আবার ব্যবহার করতে পারবেন।',
    leadThreshold: 'আপনার কোটা ব্যবহার {threshold} সতর্কতা সীমা অতিক্রম করেছে।',
    leadExhausted: 'কোটা 100% শেষ হয়ে গেছে (0% বাকি)।',
    leadPreReset: '{window} উইন্ডো {mins} পর রিসেট হতে যাচ্ছে।',
    leadBurnRate: 'বর্তমান গতিতে রিসেটের আগেই ~{eta} এর মধ্যে কোটা শেষ হতে পারে।',
    leadTest: 'আপনার নোটিফিকেশন সঠিকভাবে কাজ করছে!',
    desktopResetBody: '{window} রিসেট হয়েছে ({usage})।',
    desktopThresholdBody: '{window} {threshold} সীমা পার করেছে ({usage})।',
    desktopExhaustedBody: '{window} 100% ব্যবহৃত হয়েছে (0% বাকি)।',
    desktopPreResetBody: '{window} {mins} পর রিসেট হবে। {remainingNote}',
    desktopBurnRateBody: '{window} ~{eta} এর মধ্যে শেষ হতে পারে{ratePart} ({usage}{resetPart})।',
    remainingStillLeft: 'এখনো {remaining} কোটা বাকি আছে।',
    remainingExhausted: 'বর্তমানে কোটা শেষ (0% বাকি)।',
    emailSubjectReset: '[QuotaPulse] {target} {window} কোটা রিসেট হয়েছে',
    emailSubjectThreshold: '[QuotaPulse] {target} {window} কোটা {threshold} পূর্ণ',
    emailSubjectExhausted: '[QuotaPulse] {target} {window} কোটা শেষ হয়ে গেছে',
    emailSubjectPreReset: '[QuotaPulse] {target} {window} {mins} পর রিসেট হবে',
    emailSubjectBurnRate: '[QuotaPulse] {target} {window} দ্রুত খরচ সতর্কতা (~{eta} বাকি)',
    emailSubjectTest: '[{label}] টেস্ট কোটা নোটিফিকেশন',
    labelProvider: 'প্রোভাইডার',
    labelAccount: 'অ্যাকাউন্ট',
    labelWindow: 'উইন্ডো',
    labelThreshold: 'সীমা',
    labelUsage: 'ব্যবহার',
    labelBurnRate: 'খরচের গতি',
    labelProjectedExhaustion: 'সম্ভাব্য শেষ',
    labelResetsIn: 'রিসেট বাকি',
    labelResetsAt: 'রিসেট হবে',
    labelNextReset: 'পরবর্তী রিসেট',
    labelDetectedAt: 'সময়',
    labelSentAt: 'পাঠানো হয়েছে',
    wordUsed: 'ব্যবহৃত',
    wordLeft: 'বাকি',
    wordRefreshed: 'কোটা রিফ্রেশ হয়েছে',
    footerNote: 'QuotaPulse থেকে স্বয়ংক্রিয়ভাবে পাঠানো হয়েছে'
  }),

  'zh-TW': Object.freeze({
    badgeReset: '額度已重置',
    badgeWarning: '額度警告',
    badgeExhausted: '額度已用盡',
    badgePreReset: '重置提醒',
    badgeBurnRate: '高消耗警告',
    badgeTest: '測試通知',
    headlineReset: '{target} — {window} 額度已重置！',
    headlineThreshold: '{target} — {window} 已達 {threshold}',
    headlineExhausted: '{target} — {window} 額度已用盡！',
    headlinePreReset: '{target} — {window} 將於 {mins} 後重置',
    headlineBurnRate: '{target} — {window} 消耗過快（約剩 {eta}）',
    headlineTest: '{label} — 測試通知',
    desktopResetTitle: '{target} 額度已重置',
    desktopThresholdTitle: '{target} 已使用 {used}',
    desktopExhaustedTitle: '{target} 額度已用盡',
    desktopPreResetTitle: '{target} 將於 {mins} 後重置',
    desktopBurnRateTitle: '{target} 額度消耗過快',
    desktopTestTitle: '{label} — 測試通知',
    leadReset: '額度已刷新，現在可以繼續使用。',
    leadThreshold: '使用量已超過 {threshold} 警告門檻。',
    leadExhausted: '額度已達 100%（剩餘 0%）。',
    leadPreReset: '{window} 視窗將於 {mins} 後重置。',
    leadBurnRate: '依目前速度，額度預計在約 {eta} 後耗盡。',
    leadTest: '您的通知設定運作正常。',
    desktopResetBody: '{window} 已重置（{usage}）。',
    desktopThresholdBody: '{window} 已超過 {threshold}（{usage}）。',
    desktopExhaustedBody: '{window} 已達 100%（剩餘 0%）。',
    desktopPreResetBody: '{window} 將於 {mins} 後重置。{remainingNote}',
    desktopBurnRateBody: '{window} 預計約 {eta} 後耗盡{ratePart}（{usage}{resetPart}）。',
    remainingStillLeft: '目前仍剩餘 {remaining} 額度。',
    remainingExhausted: '目前已用盡（剩餘 0%）。',
    emailSubjectReset: '[QuotaPulse] {target} {window} 額度已重置',
    emailSubjectThreshold: '[QuotaPulse] {target} {window} 已達 {threshold}',
    emailSubjectExhausted: '[QuotaPulse] {target} {window} 額度已用盡',
    emailSubjectPreReset: '[QuotaPulse] {target} {window} 將於 {mins} 後重置',
    emailSubjectBurnRate: '[QuotaPulse] {target} {window} 高消耗警告（約剩 {eta}）',
    emailSubjectTest: '[{label}] 測試額度通知',
    labelProvider: '服務商',
    labelAccount: '帳號',
    labelWindow: '週期',
    labelThreshold: '門檻',
    labelUsage: '使用量',
    labelBurnRate: '消耗速率',
    labelProjectedExhaustion: '預計耗盡',
    labelResetsIn: '距離重置',
    labelResetsAt: '重置時間',
    labelNextReset: '下次重置',
    labelDetectedAt: '偵測時間',
    labelSentAt: '發送時間',
    wordUsed: '已用',
    wordLeft: '剩餘',
    wordRefreshed: '額度已刷新',
    footerNote: '由 QuotaPulse 自動發送'
  }),

  'zh-CN': Object.freeze({
    badgeReset: '额度已重置',
    badgeWarning: '额度预警',
    badgeExhausted: '额度已用尽',
    badgePreReset: '重置提醒',
    badgeBurnRate: '高速消耗预警',
    badgeTest: '测试通知',
    headlineReset: '{target} — {window} 额度已重置！',
    headlineThreshold: '{target} — {window} 已达 {threshold}',
    headlineExhausted: '{target} — {window} 额度已用尽！',
    headlinePreReset: '{target} — {window} 将于 {mins} 后重置',
    headlineBurnRate: '{target} — {window} 消耗过快（约剩 {eta}）',
    headlineTest: '{label} — 测试通知',
    desktopResetTitle: '{target} 额度已重置',
    desktopThresholdTitle: '{target} 已使用 {used}',
    desktopExhaustedTitle: '{target} 额度已用尽',
    desktopPreResetTitle: '{target} 将于 {mins} 后重置',
    desktopBurnRateTitle: '{target} 额度消耗过快',
    desktopTestTitle: '{label} — 测试通知',
    leadReset: '额度已刷新，现在可以继续使用。',
    leadThreshold: '使用量已超过 {threshold} 预警阈值。',
    leadExhausted: '额度已达 100%（剩余 0%）。',
    leadPreReset: '{window} 窗口将于 {mins} 后重置。',
    leadBurnRate: '按当前速率，额度预计在约 {eta} 后耗尽。',
    leadTest: '您的通知配置运行正常。',
    desktopResetBody: '{window} 已重置（{usage}）。',
    desktopThresholdBody: '{window} 已超过 {threshold}（{usage}）。',
    desktopExhaustedBody: '{window} 已达 100%（剩余 0%）。',
    desktopPreResetBody: '{window} 将于 {mins} 后重置。{remainingNote}',
    desktopBurnRateBody: '{window} 预计约 {eta} 后耗尽{ratePart}（{usage}{resetPart}）。',
    remainingStillLeft: '当前仍剩余 {remaining} 额度。',
    remainingExhausted: '当前已用尽（剩余 0%）。',
    emailSubjectReset: '[QuotaPulse] {target} {window} 额度已重置',
    emailSubjectThreshold: '[QuotaPulse] {target} {window} 已达 {threshold}',
    emailSubjectExhausted: '[QuotaPulse] {target} {window} 额度已用尽',
    emailSubjectPreReset: '[QuotaPulse] {target} {window} 将于 {mins} 后重置',
    emailSubjectBurnRate: '[QuotaPulse] {target} {window} 高速消耗预警（约剩 {eta}）',
    emailSubjectTest: '[{label}] 测试额度通知',
    labelProvider: '服务商',
    labelAccount: '账号',
    labelWindow: '周期',
    labelThreshold: '阈值',
    labelUsage: '用量',
    labelBurnRate: '消耗速率',
    labelProjectedExhaustion: '预计耗尽',
    labelResetsIn: '距离重置',
    labelResetsAt: '重置时间',
    labelNextReset: '下次重置',
    labelDetectedAt: '检测时间',
    labelSentAt: '发送时间',
    wordUsed: '已用',
    wordLeft: '剩余',
    wordRefreshed: '额度已刷新',
    footerNote: '由 QuotaPulse 自动发送'
  }),

  ja: Object.freeze({
    badgeReset: 'クォータリセット',
    badgeWarning: '使用量警告',
    badgeExhausted: 'クォータ上限到達',
    badgePreReset: 'リセット予告',
    badgeBurnRate: '消費速度警告',
    badgeTest: 'テスト通知',
    headlineReset: '{target} — {window} クォータがリセットされました！',
    headlineThreshold: '{target} — {window} が {threshold} に到達',
    headlineExhausted: '{target} — {window} クォータを使い切りました！',
    headlinePreReset: '{target} — {window} あと {mins} でリセット',
    headlineBurnRate: '{target} — {window} 消費が高速です（残り約 {eta}）',
    headlineTest: '{label} — テスト通知',
    desktopResetTitle: '{target} クォータリセット',
    desktopThresholdTitle: '{target} 使用率 {used}',
    desktopExhaustedTitle: '{target} クォータ上限到達',
    desktopPreResetTitle: '{target} あと {mins} でリセット',
    desktopBurnRateTitle: '{target} クォータ消費が高速です',
    desktopTestTitle: '{label} — テスト通知',
    leadReset: 'クォータが回復し、再度利用できます。',
    leadThreshold: '使用率が {threshold} の警告しきい値を超えました。',
    leadExhausted: 'クォータが 100% に達しました（残り 0%）。',
    leadPreReset: '{window} ウィンドウはあと {mins} でリセットされます。',
    leadBurnRate: '現在のペースではリセット前の約 {eta} で枯渇する見込みです。',
    leadTest: '通知設定は正常に動作しています。',
    desktopResetBody: '{window} がリセットされました（{usage}）。',
    desktopThresholdBody: '{window} が {threshold} を超過（{usage}）。',
    desktopExhaustedBody: '{window} が 100% に達しました（残り 0%）。',
    desktopPreResetBody: '{window} はあと {mins} でリセット。{remainingNote}',
    desktopBurnRateBody: '{window} は約 {eta} で枯渇見込み{ratePart}（{usage}{resetPart}）。',
    remainingStillLeft: '残り {remaining} 利用可能です。',
    remainingExhausted: '現在使い切っています（残り 0%）。',
    emailSubjectReset: '[QuotaPulse] {target} {window} クォータリセット',
    emailSubjectThreshold: '[QuotaPulse] {target} {window} 使用率 {threshold} 到達',
    emailSubjectExhausted: '[QuotaPulse] {target} {window} クォータ上限到達',
    emailSubjectPreReset: '[QuotaPulse] {target} {window} あと {mins} でリセット',
    emailSubjectBurnRate: '[QuotaPulse] {target} {window} 消費速度警告（残り約 {eta}）',
    emailSubjectTest: '[{label}] テスト通知',
    labelProvider: 'プロバイダー',
    labelAccount: 'アカウント',
    labelWindow: 'ウィンドウ',
    labelThreshold: 'しきい値',
    labelUsage: '使用状況',
    labelBurnRate: '消費速度',
    labelProjectedExhaustion: '枯渇予測',
    labelResetsIn: 'リセットまで',
    labelResetsAt: 'リセット時刻',
    labelNextReset: '次回リセット',
    labelDetectedAt: '検知時刻',
    labelSentAt: '送信時刻',
    wordUsed: '使用済み',
    wordLeft: '残り',
    wordRefreshed: 'クォータ回復済み',
    footerNote: 'QuotaPulse より自動送信'
  }),

  ko: Object.freeze({
    badgeReset: '할당량 초기화',
    badgeWarning: '사용량 경고',
    badgeExhausted: '할당량 소진',
    badgePreReset: '초기화 알림',
    badgeBurnRate: '빠른 소진 경고',
    badgeTest: '테스트 알림',
    headlineReset: '{target} — {window} 할당량이 초기화되었습니다!',
    headlineThreshold: '{target} — {window} 사용량 {threshold} 도달',
    headlineExhausted: '{target} — {window} 할당량이 소진되었습니다!',
    headlinePreReset: '{target} — {window} {mins} 후 초기화',
    headlineBurnRate: '{target} — {window} 빠른 소진 중 (약 {eta} 남음)',
    headlineTest: '{label} — 테스트 알림',
    desktopResetTitle: '{target} 할당량 초기화',
    desktopThresholdTitle: '{target} {used} 사용됨',
    desktopExhaustedTitle: '{target} 할당량 소진',
    desktopPreResetTitle: '{target} {mins} 후 초기화',
    desktopBurnRateTitle: '{target} 할당량 빠른 소진',
    desktopTestTitle: '{label} — 테스트 알림',
    leadReset: '할당량이 갱신되어 다시 사용할 수 있습니다.',
    leadThreshold: '사용량이 {threshold} 경고 기준을 초과했습니다.',
    leadExhausted: '할당량이 100% 소진되었습니다 (0% 남음).',
    leadPreReset: '{window} 창이 {mins} 후 초기화됩니다.',
    leadBurnRate: '현재 속도로는 초기화 전 약 {eta} 내에 소진될 예정입니다.',
    leadTest: '알림 설정이 정상적으로 작동하고 있습니다.',
    desktopResetBody: '{window} 초기화됨 ({usage}).',
    desktopThresholdBody: '{window} {threshold} 초과 ({usage}).',
    desktopExhaustedBody: '{window} 100% 사용됨 (0% 남음).',
    desktopPreResetBody: '{window} {mins} 후 초기화. {remainingNote}',
    desktopBurnRateBody: '{window} 약 {eta} 후 소진 예상{ratePart} ({usage}{resetPart}).',
    remainingStillLeft: '아직 {remaining} 남아 있습니다.',
    remainingExhausted: '현재 소진되었습니다 (0% 남음).',
    emailSubjectReset: '[QuotaPulse] {target} {window} 할당량 초기화',
    emailSubjectThreshold: '[QuotaPulse] {target} {window} {threshold} 도달',
    emailSubjectExhausted: '[QuotaPulse] {target} {window} 할당량 소진',
    emailSubjectPreReset: '[QuotaPulse] {target} {window} {mins} 후 초기화',
    emailSubjectBurnRate: '[QuotaPulse] {target} {window} 빠른 소진 경고 (약 {eta} 남음)',
    emailSubjectTest: '[{label}] 테스트 할당량 알림',
    labelProvider: '프로바이더',
    labelAccount: '계정',
    labelWindow: '윈도우',
    labelThreshold: '기준',
    labelUsage: '사용량',
    labelBurnRate: '소진 속도',
    labelProjectedExhaustion: '예상 소진',
    labelResetsIn: '초기화까지',
    labelResetsAt: '초기화 시각',
    labelNextReset: '다음 초기화',
    labelDetectedAt: '감지 시각',
    labelSentAt: '전송 시각',
    wordUsed: '사용',
    wordLeft: '남음',
    wordRefreshed: '할당량 갱신됨',
    footerNote: 'QuotaPulse에서 자동 발송됨'
  })
});

function matchSupportedLocale(rawValue) {
  const raw = String(rawValue === null || rawValue === undefined ? '' : rawValue).trim();
  if (!raw) return '';
  const lower = raw.toLowerCase().replace(/_/g, '-');
  if (lower === 'auto') return '';
  if (lower === 'bn' || lower.startsWith('bn-')) return 'bn';
  if (lower === 'en' || lower.startsWith('en-')) return 'en';
  if (lower === 'ja' || lower.startsWith('ja-')) return 'ja';
  if (lower === 'ko' || lower.startsWith('ko-')) return 'ko';
  if (
    lower === 'zh-tw'
    || lower === 'zh-hk'
    || lower === 'zh-mo'
    || lower.startsWith('zh-hant')
  ) {
    return 'zh-TW';
  }
  if (lower === 'zh' || lower === 'zh-cn' || lower === 'zh-sg' || lower.startsWith('zh-hans') || lower.startsWith('zh-')) {
    return 'zh-CN';
  }
  return '';
}

function normalizeNotificationLanguage(value) {
  const raw = String(value === null || value === undefined ? '' : value).trim();
  if (!raw || raw.toLowerCase() === 'auto') return 'auto';
  return matchSupportedLocale(raw) || 'auto';
}

function validateNotificationLanguage(value) {
  if (value === undefined || value === null || value === '') return true;
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.toLowerCase() === 'auto') return true;
  return Boolean(matchSupportedLocale(trimmed));
}

function resolveNotificationLanguage(configuredLanguage, fallbackLocale = '') {
  const explicit = matchSupportedLocale(configuredLanguage);
  if (explicit) return explicit;
  const fallback = matchSupportedLocale(fallbackLocale);
  if (fallback) return fallback;
  return 'en';
}

function getNotificationMessages(locale = 'en') {
  const resolved = resolveNotificationLanguage(locale);
  return MESSAGE_CATALOG[resolved] || MESSAGE_CATALOG.en;
}

function interpolateMessage(template, vars = {}) {
  return String(template || '').replace(/\{([a-zA-Z0-9_]+)\}/g, (_, key) => (
    Object.hasOwn(vars, key) && vars[key] !== undefined && vars[key] !== null
      ? String(vars[key])
      : ''
  ));
}

module.exports = {
  MESSAGE_CATALOG,
  NOTIFICATION_LANGUAGES,
  SUPPORTED_MESSAGE_LOCALES,
  getNotificationMessages,
  interpolateMessage,
  normalizeNotificationLanguage,
  resolveNotificationLanguage,
  validateNotificationLanguage
};
