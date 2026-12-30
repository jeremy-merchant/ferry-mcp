/** Scripts of the sign-in pages. They are served as files, because the pages allow no inline script. */

/** Shows or hides the token, and sends the form where a browser does not do it by itself. */
export const APPROVE_SCRIPT = `
(() => {
  const input = document.getElementById("owner_token");
  if (!(input instanceof HTMLInputElement)) return;

  const eye = document.getElementById("owner_token_toggle");
  if (eye instanceof HTMLButtonElement) {
    const { labelShow = "Show owner token", labelHide = "Hide owner token" } = eye.dataset;
    const show = (shown) => {
      input.type = shown ? "text" : "password";
      eye.setAttribute("aria-pressed", String(shown));
      eye.setAttribute("aria-label", shown ? labelHide : labelShow);
    };
    eye.addEventListener("click", () => show(input.type === "password"));
    show(false);
  }

// A few Android autofill implementations show a populated password but
// prevent native form validation from dispatching a submit. Send the same
// origin POST explicitly; the server still verifies the owner token.
const form = input.form;
const approve = form?.querySelector('button[type="submit"]');
if (!(form instanceof HTMLFormElement) || !(approve instanceof HTMLButtonElement)) return;
const hint = document.getElementById("owner_token_hint");
const originalLabel = approve.textContent || "Approve";
let sending = false;
form.noValidate = true;
const sendApproval = (event) => {
  event.preventDefault();
  if (sending) return;
  if (!input.value.trim()) {
    input.focus();
    if (hint) hint.textContent = document.documentElement.lang === "ko" ? "소유자 토큰을 입력하세요." : "Enter your owner token.";
    return;
  }
  sending = true;
  approve.disabled = true;
  approve.textContent = document.documentElement.lang === "ko" ? "승인 요청 전송 중..." : "Submitting approval...";
  HTMLFormElement.prototype.submit.call(form);
  window.setTimeout(() => {
    if (!sending || document.hidden) return;
    sending = false;
    approve.disabled = false;
    approve.textContent = originalLabel;
    if (hint) hint.textContent = document.documentElement.lang === "ko" ? "이동하지 않았다면 다시 승인하세요." : "If the page did not change, try approval again.";
  }, 8000);
};
approve.addEventListener("click", sendApproval);
form.addEventListener("submit", sendApproval);
})();
`.trimStart();

/** Continues to the app that asked, after the owner approved it. */
export const CONTINUE_SCRIPT = `
(() => {
  const link = document.getElementById("continue-link");
  if (!(link instanceof HTMLAnchorElement)) return;
  const destination = new URL(link.href);
  if (destination.protocol !== "https:" || destination.hostname !== "oauth-redirect.googleusercontent.com") return;
  // A top-level GET avoids Android's POST->302 form-navigation restrictions.
  window.setTimeout(() => window.location.assign(destination.href), 350);
})();
`.trimStart();
