// アクセスの計測（Google アナリティクス）。どのビラから何人来て、解けて、アプリへ進んだかを数える。
// 送る内容を変えたら privacy/index.html の説明も合わせて直す。
// 公開ページ以外（手元での確認）と ?debug、プライバシーのページで計測を止めた端末では、何も読み込まず送らない。
(() => {
  const MEASUREMENT_ID = 'G-ZZZHSBJMP9';
  const PUBLIC_HOST = 'shogi.altlook.co.jp';
  const OPT_OUT_KEY = 'analytics_off';
  const params = new URLSearchParams(location.search);

  let optedOut = false;
  try { optedOut = localStorage.getItem(OPT_OUT_KEY) === '1'; } catch (e) { /* 保存できない設定のブラウザ */ }

  /** 計測を止める・再開する（プライバシーのページのボタン用）。 */
  window.analyticsChoice = {
    isOff: () => optedOut,
    set(off) {
      if (off) localStorage.setItem(OPT_OUT_KEY, '1');
      else localStorage.removeItem(OPT_OUT_KEY);
      optedOut = off;
      window[`ga-disable-${MEASUREMENT_ID}`] = off; // もう読み込んでいるページでも止める
    },
  };

  // 来た道: ビラの QR は ?from=flyer（貼った場所を分けるなら ?from=flyer-yoshida）、共有のリンクは ?from=share
  const [source, ...rest] = (params.get('from') || '').split('-');
  const place = rest.join('-');
  const config = {
    allow_google_signals: false, // 広告向けの機能は使わない
    allow_ad_personalization_signals: false,
  };
  if (source === 'flyer') Object.assign(config, { campaign_source: 'flyer', campaign_medium: 'qr', campaign_name: place || 'flyer' });
  if (source === 'share') Object.assign(config, { campaign_source: 'share', campaign_medium: 'social', campaign_name: 'share' });

  const enabled = location.hostname === PUBLIC_HOST && !params.has('debug') && !optedOut;
  if (!enabled) {
    // 送らずに、何を送るはずだったかだけ残す（確認用）
    const log = [['config', config]];
    window.analyticsLog = log;
    window.track = (name, values) => { log.push([name, values || {}]); };
    return;
  }

  window.dataLayer = window.dataLayer || [];
  window.gtag = function gtag() { window.dataLayer.push(arguments); };
  window.gtag('js', new Date());
  window.gtag('config', MEASUREMENT_ID, config);
  window.track = (name, values) => window.gtag('event', name, values || {});
  const script = document.createElement('script');
  script.async = true;
  script.src = `https://www.googletagmanager.com/gtag/js?id=${MEASUREMENT_ID}`;
  document.head.appendChild(script);
})();
