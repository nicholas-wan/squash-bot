// Telegram signs startapp. It carries the originating group and optionally
// a court, the tab, the screenshot list or one specific receipt.
// Without a configured Mini App, buttons use Telegram callbacks instead.
function targetSuffix(target) {
  if (!target) return '';
  if (target === 'tab' || /^screenshots(?:_\d+)?$/.test(target)) return `_${target}`;
  return `_b${target}`;
}

export function miniAppLink(env, chatId, target = null) {
  if (!env.MINI_APP_URL) return null;
  let link;
  try {
    link = new URL(env.MINI_APP_URL);
  } catch {
    console.log(`MINI_APP_URL is not a URL: ${env.MINI_APP_URL}`);
    return null;
  }
  link.searchParams.set('startapp', `g${chatId}${targetSuffix(target)}`);
  link.searchParams.set('mode', 'compact');
  return link.toString();
}
