import { geminiServer } from "./return-address.js";

interface PageText {
  title: string;
  button: string;
  intro: string;
  client: string;
  access: string;
  address: string;
  token: string;
  hint: string;
  wrong: string;
  wait: string;
  show: string;
  hide: string;
}

const TEXT = {
  en: {
    title: "Connect Ferry",
    button: "Authorize Ferry",
    intro: "To let this app use Ferry, enter the owner token shown in Ferry on your computer.",
    client: "App",
    access: "Access",
    address: "Ferry address",
    token: "Owner token",
    hint: "Ferry checks the token on your computer. This page does not keep it.",
    wrong: "That owner token is not correct.",
    wait: "Too many attempts. Please wait before trying again.",
    show: "Show owner token",
    hide: "Hide owner token",
  },
  ko: {
    title: "Ferry 연결",
    button: "Ferry 승인",
    intro: "이 앱이 Ferry를 쓰게 하려면 컴퓨터의 Ferry에 표시된 소유자 토큰을 입력하세요.",
    client: "앱",
    access: "접근 범위",
    address: "Ferry 주소",
    token: "소유자 토큰",
    hint: "토큰은 내 컴퓨터에서만 확인하고 이 페이지에는 남기지 않아요.",
    wrong: "소유자 토큰이 맞지 않아요.",
    wait: "시도 횟수가 너무 많아요. 잠시 뒤에 다시 해주세요.",
    show: "토큰 보기",
    hide: "토큰 숨기기",
  },
  ja: {
    title: "Ferry に接続",
    button: "Ferry を承認",
    intro: "このアプリに Ferry の利用を許可するには、パソコンの Ferry に表示されたオーナートークンを入力してください。",
    client: "アプリ",
    access: "アクセス範囲",
    address: "Ferry のアドレス",
    token: "オーナートークン",
    hint: "トークンはお使いのパソコンで確認され、このページには残りません。",
    wrong: "オーナートークンが正しくありません。",
    wait: "試行回数が多すぎます。しばらくしてからやり直してください。",
    show: "トークンを表示",
    hide: "トークンを隠す",
  },
  "zh-Hans": {
    title: "连接 Ferry",
    button: "授权 Ferry",
    intro: "要允许此应用使用 Ferry，请输入电脑上 Ferry 显示的所有者令牌。",
    client: "应用",
    access: "访问范围",
    address: "Ferry 地址",
    token: "所有者令牌",
    hint: "令牌只在您的电脑上核对，本页面不会保留。",
    wrong: "所有者令牌不正确。",
    wait: "尝试次数过多，请稍后再试。",
    show: "显示令牌",
    hide: "隐藏令牌",
  },
  "zh-Hant": {
    title: "連接 Ferry",
    button: "授權 Ferry",
    intro: "若要允許此應用程式使用 Ferry，請輸入電腦上 Ferry 顯示的擁有者權杖。",
    client: "應用程式",
    access: "存取範圍",
    address: "Ferry 位址",
    token: "擁有者權杖",
    hint: "權杖只在您的電腦上核對，本頁面不會保留。",
    wrong: "擁有者權杖不正確。",
    wait: "嘗試次數過多，請稍後再試。",
    show: "顯示權杖",
    hide: "隱藏權杖",
  },
  es: {
    title: "Conectar Ferry",
    button: "Autorizar Ferry",
    intro: "Para que esta aplicación use Ferry, introduce el token de propietario que muestra Ferry en tu ordenador.",
    client: "Aplicación",
    access: "Acceso",
    address: "Dirección de Ferry",
    token: "Token de propietario",
    hint: "Ferry comprueba el token en tu ordenador. Esta página no lo guarda.",
    wrong: "El token de propietario no es correcto.",
    wait: "Demasiados intentos. Espera un poco antes de volver a probar.",
    show: "Mostrar el token",
    hide: "Ocultar el token",
  },
  fr: {
    title: "Connecter Ferry",
    button: "Autoriser Ferry",
    intro: "Pour permettre à cette application d'utiliser Ferry, saisissez le jeton propriétaire affiché par Ferry sur votre ordinateur.",
    client: "Application",
    access: "Accès",
    address: "Adresse de Ferry",
    token: "Jeton propriétaire",
    hint: "Ferry contrôle le jeton sur votre ordinateur. Cette page ne le conserve pas.",
    wrong: "Ce jeton propriétaire est incorrect.",
    wait: "Trop de tentatives. Patientez avant de réessayer.",
    show: "Afficher le jeton",
    hide: "Masquer le jeton",
  },
  de: {
    title: "Ferry verbinden",
    button: "Ferry autorisieren",
    intro: "Damit diese App Ferry nutzen darf, geben Sie das Besitzer-Token ein, das Ferry auf Ihrem Computer anzeigt.",
    client: "App",
    access: "Zugriff",
    address: "Ferry-Adresse",
    token: "Besitzer-Token",
    hint: "Ferry prüft das Token auf Ihrem Computer. Diese Seite behält es nicht.",
    wrong: "Das Besitzer-Token ist nicht richtig.",
    wait: "Zu viele Versuche. Bitte warten Sie, bevor Sie es erneut versuchen.",
    show: "Token anzeigen",
    hide: "Token verbergen",
  },
  "pt-BR": {
    title: "Conectar Ferry",
    button: "Autorizar Ferry",
    intro: "Para permitir que este aplicativo use o Ferry, digite o token do proprietário exibido pelo Ferry no seu computador.",
    client: "Aplicativo",
    access: "Acesso",
    address: "Endereço do Ferry",
    token: "Token do proprietário",
    hint: "O Ferry confere o token no seu computador. Esta página não o guarda.",
    wrong: "O token do proprietário está incorreto.",
    wait: "Muitas tentativas. Aguarde antes de tentar de novo.",
    show: "Mostrar o token",
    hide: "Ocultar o token",
  },
  it: {
    title: "Connetti Ferry",
    button: "Autorizza Ferry",
    intro: "Per consentire a questa app di usare Ferry, inserisci il token proprietario mostrato da Ferry sul tuo computer.",
    client: "App",
    access: "Accesso",
    address: "Indirizzo di Ferry",
    token: "Token proprietario",
    hint: "Ferry controlla il token sul tuo computer. Questa pagina non lo conserva.",
    wrong: "Il token proprietario non è corretto.",
    wait: "Troppi tentativi. Attendi prima di riprovare.",
    show: "Mostra il token",
    hide: "Nascondi il token",
  },
  nl: {
    title: "Ferry verbinden",
    button: "Ferry autoriseren",
    intro: "Voer het eigenaarstoken in dat Ferry op je computer toont om deze app Ferry te laten gebruiken.",
    client: "App",
    access: "Toegang",
    address: "Ferry-adres",
    token: "Eigenaarstoken",
    hint: "Ferry controleert het token op je computer. Deze pagina bewaart het niet.",
    wrong: "Het eigenaarstoken klopt niet.",
    wait: "Te veel pogingen. Wacht even voordat je het opnieuw probeert.",
    show: "Token tonen",
    hide: "Token verbergen",
  },
  pl: {
    title: "Połącz Ferry",
    button: "Autoryzuj Ferry",
    intro: "Aby ta aplikacja mogła używać Ferry, wpisz token właściciela widoczny w Ferry na Twoim komputerze.",
    client: "Aplikacja",
    access: "Dostęp",
    address: "Adres Ferry",
    token: "Token właściciela",
    hint: "Ferry sprawdza token na Twoim komputerze. Ta strona go nie przechowuje.",
    wrong: "Token właściciela jest nieprawidłowy.",
    wait: "Zbyt wiele prób. Odczekaj chwilę i spróbuj ponownie.",
    show: "Pokaż token",
    hide: "Ukryj token",
  },
  ru: {
    title: "Подключить Ferry",
    button: "Авторизовать Ferry",
    intro: "Чтобы разрешить этому приложению использовать Ferry, введите токен владельца, показанный в Ferry на вашем компьютере.",
    client: "Приложение",
    access: "Доступ",
    address: "Адрес Ferry",
    token: "Токен владельца",
    hint: "Ferry проверяет токен на вашем компьютере. Эта страница его не хранит.",
    wrong: "Неверный токен владельца.",
    wait: "Слишком много попыток. Подождите и попробуйте снова.",
    show: "Показать токен",
    hide: "Скрыть токен",
  },
  tr: {
    title: "Ferry bağlantısı",
    button: "Ferry'i yetkilendir",
    intro: "Bu uygulamanın Ferry'yi kullanmasına izin vermek için bilgisayarınızdaki Ferry'de görünen sahip anahtarını girin.",
    client: "Uygulama",
    access: "Erişim",
    address: "Ferry adresi",
    token: "Sahip anahtarı",
    hint: "Ferry anahtarı bilgisayarınızda denetler. Bu sayfa onu tutmaz.",
    wrong: "Sahip anahtarı doğru değil.",
    wait: "Çok fazla deneme yapıldı. Yeniden denemeden önce bekleyin.",
    show: "Anahtarı göster",
    hide: "Anahtarı gizle",
  },
  vi: {
    title: "Kết nối Ferry",
    button: "Ủy quyền Ferry",
    intro: "Để cho phép ứng dụng này dùng Ferry, hãy nhập mã chủ sở hữu hiển thị trong Ferry trên máy tính của bạn.",
    client: "Ứng dụng",
    access: "Quyền truy cập",
    address: "Địa chỉ Ferry",
    token: "Mã chủ sở hữu",
    hint: "Ferry kiểm tra mã ngay trên máy tính của bạn. Trang này không giữ lại mã.",
    wrong: "Mã chủ sở hữu không đúng.",
    wait: "Bạn đã thử quá nhiều lần. Hãy đợi một lát rồi thử lại.",
    show: "Hiện mã",
    hide: "Ẩn mã",
  },
  id: {
    title: "Hubungkan Ferry",
    button: "Otorisasi Ferry",
    intro: "Agar aplikasi ini dapat memakai Ferry, masukkan token pemilik yang tampil di Ferry pada komputer Anda.",
    client: "Aplikasi",
    access: "Akses",
    address: "Alamat Ferry",
    token: "Token pemilik",
    hint: "Ferry memeriksa token di komputer Anda. Halaman ini tidak menyimpannya.",
    wrong: "Token pemilik tidak benar.",
    wait: "Terlalu banyak percobaan. Tunggu sebentar sebelum mencoba lagi.",
    show: "Tampilkan token",
    hide: "Sembunyikan token",
  },
  th: {
    title: "เชื่อมต่อ Ferry",
    button: "อนุมัติ Ferry",
    intro: "หากต้องการให้แอปนี้ใช้ Ferry ได้ ให้ป้อนโทเค็นเจ้าของที่แสดงใน Ferry บนคอมพิวเตอร์ของคุณ",
    client: "แอป",
    access: "การเข้าถึง",
    address: "ที่อยู่ Ferry",
    token: "โทเค็นเจ้าของ",
    hint: "Ferry ตรวจโทเค็นบนคอมพิวเตอร์ของคุณ หน้านี้ไม่เก็บโทเค็นไว้",
    wrong: "โทเค็นเจ้าของไม่ถูกต้อง",
    wait: "ลองหลายครั้งเกินไป โปรดรอสักครู่แล้วลองใหม่",
    show: "แสดงโทเค็น",
    hide: "ซ่อนโทเค็น",
  },
  ar: {
    title: "ربط Ferry",
    button: "تخويل Ferry",
    intro: "للسماح لهذا التطبيق باستخدام Ferry، أدخل رمز المالك الظاهر في Ferry على حاسوبك.",
    client: "التطبيق",
    access: "الوصول",
    address: "عنوان Ferry",
    token: "رمز المالك",
    hint: "يتحقق Ferry من الرمز على حاسوبك، ولا تحتفظ به هذه الصفحة.",
    wrong: "رمز المالك غير صحيح.",
    wait: "محاولات كثيرة جدًا. انتظر قليلًا ثم حاول مرة أخرى.",
    show: "إظهار الرمز",
    hide: "إخفاء الرمز",
  },
  hi: {
    title: "Ferry कनेक्ट करें",
    button: "Ferry को अनुमति दें",
    intro: "इस ऐप को Ferry इस्तेमाल करने देने के लिए अपने कंप्यूटर के Ferry में दिख रहा ओनर टोकन डालें।",
    client: "ऐप",
    access: "पहुँच",
    address: "Ferry का पता",
    token: "ओनर टोकन",
    hint: "Ferry टोकन की जाँच आपके कंप्यूटर पर करता है। यह पेज उसे नहीं रखता।",
    wrong: "ओनर टोकन सही नहीं है।",
    wait: "बहुत ज़्यादा कोशिशें हुईं। थोड़ा रुककर फिर कोशिश करें।",
    show: "टोकन दिखाएँ",
    hide: "टोकन छिपाएँ",
  },
  uk: {
    title: "Підключити Ferry",
    button: "Авторизувати Ferry",
    intro: "Щоб дозволити цій програмі користуватися Ferry, введіть токен власника, який показує Ferry на вашому комп'ютері.",
    client: "Програма",
    access: "Доступ",
    address: "Адреса Ferry",
    token: "Токен власника",
    hint: "Ferry перевіряє токен на вашому комп'ютері. Ця сторінка його не зберігає.",
    wrong: "Неправильний токен власника.",
    wait: "Забагато спроб. Зачекайте, перш ніж спробувати знову.",
    show: "Показати токен",
    hide: "Сховати токен",
  },
} satisfies Record<string, PageText>;

export type PageLocale = keyof typeof TEXT;

/** The best supported language. A list the app sends (ui_locales) comes before the browser's own; English otherwise. */
export function pageLocale(uiLocales: string | undefined, acceptLanguage: string | undefined): PageLocale {
  const wanted = (uiLocales?.trim().replace(/\s+/g, ",") || acceptLanguage || "")
    .split(",")
    .map((entry) => {
      const [tag = "", ...options] = entry.trim().split(";");
      const quality = options.map((option) => /^\s*q=([\d.]+)/.exec(option)?.[1]).find(Boolean);
      return { tag: tag.toLowerCase(), quality: quality === undefined ? 1 : Number(quality) };
    })
    .filter(({ quality }) => quality > 0)
    .sort((left, right) => right.quality - left.quality);
  for (const { tag } of wanted) {
    const language = tag.split("-")[0]!;
    if (language === "zh") return /hant|tw|hk|mo/.test(tag) ? "zh-Hant" : "zh-Hans";
    if (language === "pt") return "pt-BR";
    if (Object.hasOwn(TEXT, language)) return language as PageLocale;
  }
  return "en";
}

/** Makes text safe to stand in a page, also inside an attribute. */
const plain = (text: string): string => text.replace(/[&<>"']/gu, (character) => `&#${character.charCodeAt(0)};`);

const direction = (locale: PageLocale): string => (locale === "ar" ? "rtl" : "ltr");

export interface ApprovalPage {
  locale: PageLocale;
  appName: string;
  server: string;
  returnTo: string;
  /** What the app asked for, under the names OAuth uses. The form sends it again, together with the owner token. */
  request: { [name: string]: string | undefined };
  problem?: "wrong" | "wait";
}

/** Asks the owner to approve one app by entering the owner token. */
export function approvalHtml(page: ApprovalPage): string {
  const words = TEXT[page.locale];
  const korean = page.locale === "ko";
  const returnLabel = geminiServer(page.returnTo)
    ? (korean ? "Gemini 계정 콜백" : "Gemini account callback")
    : (korean ? "승인 후 이동할 주소" : "Authorization callback");
  const facts = [[words.client, page.appName], [words.access, "Ferry"], [words.address, page.server], [returnLabel, page.returnTo]] as const;
  const rows = facts.map(([label, value]) => `<dt>${plain(label)}</dt><dd>${plain(value)}</dd>`).join("\n      ");
  const hidden = Object.entries(page.request)
    .flatMap(([name, value]) => (value === undefined ? [] : [`<input type="hidden" name="${name}" value="${plain(value)}" />`]))
    .join("\n      ");
  const problem = page.problem ? `<p class="problem" role="alert">${plain(words[page.problem])}</p>` : "";
  return `<!doctype html>
<html lang="${page.locale}" dir="${direction(page.locale)}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${plain(words.title)}</title>
  <style>
    :root { color-scheme: light dark; --page: #e8f3f7; --card: #fff; --ink: #102337; --soft: #456477; --line: #cfdfe6; --accent: #087f9b; }
    @media (prefers-color-scheme: dark) {
      :root { --page: #07111d; --card: #08192a; --ink: #f8fafc; --soft: #9bd9e3; --line: #24445a; --accent: #18b9d4; }
    }
    * { box-sizing: border-box; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 20px;
      background: var(--page); color: var(--ink); font: 16px/1.55 system-ui, -apple-system, "Segoe UI", sans-serif; }
    main { width: min(100%, 520px); padding: 28px; border: 1px solid var(--line); border-radius: 18px; background: var(--card); }
    .brand { display: flex; align-items: center; gap: 12px; margin-bottom: 18px; font-weight: 800; }
    .brand-mark { width: 44px; height: 44px; }
    h1 { margin: 0 0 8px; font-size: 28px; line-height: 1.2; }
    p { margin: 0 0 18px; color: var(--soft); }
    dl { display: grid; grid-template-columns: auto 1fr; gap: 8px 16px; margin: 0 0 20px; font-size: 14px; }
    dt { color: var(--soft); }
    dd { margin: 0; overflow-wrap: anywhere; }
    label { display: block; margin-bottom: 6px; font-weight: 700; }
    .token { position: relative; }
    .token input { width: 100%; padding: 12px 52px 12px 12px; border: 1px solid var(--line); border-radius: 10px; background: transparent; color: inherit; font: inherit; }
    .token button { position: absolute; inset-block: 0; inset-inline-end: 0; width: 48px; border: 0; background: none; color: var(--soft); cursor: pointer; }
    .token svg { width: 22px; fill: none; stroke: currentColor; stroke-width: 1.8; }
    button[type="submit"] { width: 100%; padding: 13px; border: 0; border-radius: 10px; background: #087f9b; color: #fff; font: inherit; font-weight: 750; cursor: pointer; }
    input:focus-visible, button:focus-visible { outline: 3px solid var(--accent); outline-offset: 2px; }
    .hint { margin: 8px 0 18px; font-size: 13px; }
    .problem { padding: 10px 12px; border-radius: 10px; background: #b42318; color: #fff; }
  </style>
</head>
<body>
  <main>
    <div class="brand" aria-label="Ferry">
      <svg class="brand-mark" viewBox="0 0 64 64" role="img" aria-hidden="true">
        <rect width="64" height="64" rx="16" fill="#071f35"/>
        <circle cx="32" cy="11" r="2" fill="#3bd2e9"/>
        <path d="M32 11v7M27 17h10v6" stroke="#effcff" stroke-width="2.4" stroke-linecap="round"/>
        <path d="M20 24h24a4 4 0 0 1 4 4v11H16V28a4 4 0 0 1 4-4Z" fill="#effcff"/>
        <path d="M21 29h7v5h-7zm9.5 0h7v5h-7zm9.5 0h4v5h-4z" fill="#0b526f"/>
        <path d="M12 38h40l-6 12H18l-6-12Z" fill="#effcff"/>
        <path d="M16 44h32l-2 6H18l-2-6Z" fill="#1597b7"/>
        <path d="M15 55c5-2 9 2 14 0s9 2 14 0 7 0 9 1" fill="none" stroke="#62d9ea" stroke-width="2.2" stroke-linecap="round"/>
      </svg>
      <span>Ferry</span>
    </div>
    <h1>${plain(words.title)}</h1>
    <p>${plain(words.intro)}</p>
    ${problem}
    <dl>
      ${rows}
    </dl>
    <form method="post" action="/authorize" novalidate>
      ${hidden}
      <label for="owner_token">${plain(words.token)}</label>
      <div class="token">
        <input id="owner_token" name="owner_token" type="password" autocomplete="one-time-code" autocapitalize="off" spellcheck="false" aria-describedby="owner_token_hint" required autofocus />
        <button id="owner_token_toggle" type="button" aria-pressed="false" aria-label="${plain(words.show)}" data-label-show="${plain(words.show)}" data-label-hide="${plain(words.hide)}">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12Z" /><circle cx="12" cy="12" r="3" /></svg>
        </button>
      </div>
      <p class="hint" id="owner_token_hint">${plain(words.hint)}</p>
      <button type="submit">${plain(words.button)}</button>
    </form>
  </main>
  <script src="/assets/approve.js" defer></script>
</body>
</html>`;
}

export function geminiContinueHtml(redirectUrl: URL, locale: PageLocale): string {
  const korean = locale === "ko";
  const title = korean ? "Ferry 승인 완료" : "Ferry authorization complete";
  const detail = korean
    ? "소유자 인증이 완료되었습니다. 아래 버튼을 누르면 Gemini 연결을 마무리합니다. 자동으로 이동하지 않으면 직접 눌러주세요."
    : "Owner approval is complete. Continue to Gemini to finish connecting. If automatic navigation fails, use the button below.";
  const button = korean ? "Gemini로 돌아가기" : "Continue to Gemini";
  const href = plain(redirectUrl.href);
  return `<!doctype html>
<html lang="${plain(locale)}" dir="${direction(locale)}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${plain(title)}</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; padding: 18px; min-height: 100vh; display: flex; align-items: center; justify-content: center;
      background: #e7f9fc; color: #102337; font: 16px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
    main { width: min(100%, 560px); background: white; border-radius: 22px; padding: 32px 26px; box-shadow: 0 16px 44px #0b526f22; }
    .brand { color: #087f9b; font-weight: 700; }
    h1 { font-size: 28px; margin: 14px 0; line-height: 1.3; }
    p { color: #465569; margin: 0 0 25px; }
    a.button { display: block; background: #087f9b; color: white; text-decoration: none; text-align: center;
      padding: 15px; border-radius: 10px; font-size: 17px; font-weight: 750; }
    a.button:focus-visible { outline: 3px solid #18b9d4; outline-offset: 3px; }
  </style>
</head>
<body>
  <main>
    <div class="brand">Ferry × Gemini</div>
    <h1>${plain(title)}</h1>
    <p>${plain(detail)}</p>
    <a class="button" id="continue-link" href="${href}" rel="noreferrer">${plain(button)}</a>
  </main>
  <script src="/assets/continue.js" defer></script>
</body>
</html>`;
}
