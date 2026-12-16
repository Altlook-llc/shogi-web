// アプリのストアの URL。ストアに出たらここに入れる（問題のページと /app/ の両方が読む）。
// 入れると次の 2 つが切り替わる（その端末で行けるストアがあるときだけ）:
//   ・/app/ を開いたら、端末に合ったストアへそのまま移る（ビラの QR は /app/ のまま変えずに済む）
//   ・問題のページが「3 問までで、続きはアプリへ」の案内になる（main.js の FREE_PUZZLES）
const IOS_URL = '';
const ANDROID_URL = '';

/** この端末で開くストアの URL（まだ無ければ空）。 */
function appStoreUrl() {
  const ua = navigator.userAgent;
  if (/Android/i.test(ua)) return ANDROID_URL;
  const isIos = /iPhone|iPad|iPod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  return isIos ? IOS_URL : (IOS_URL || ANDROID_URL);
}
