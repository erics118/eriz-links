(function () {
  const button = document.getElementById("copy");
  const code = document.getElementById("code");
  const status = document.getElementById("status");

  // server pre-escapes and hljs escapes its own output, so textContent stays plain text for copy
  const language = code.dataset.language;
  // an unbundled language throws and illegal syntax throws unless ignored
  // catch so a bad highlight degrades to shown-but-plain and never skips the handler below
  if (window.hljs && language) {
    try {
      code.innerHTML = window.hljs.highlight(code.textContent, {
        language,
        ignoreIllegals: true,
      }).value;
    } catch {
      // leave the pre-rendered plain text in place
    }
  }

  let reset;
  // route the outcome through the live region so screen readers hear it, not just the button label
  function feedback(message) {
    button.textContent = message;
    status.textContent = message;
    clearTimeout(reset);
    reset = setTimeout(() => {
      button.textContent = "copy";
      status.textContent = "";
    }, 1200);
  }

  button.addEventListener("click", async () => {
    // no clipboard over plain http, so say so rather than failing silently
    if (!navigator.clipboard) {
      feedback("unavailable");
      return;
    }
    try {
      await navigator.clipboard.writeText(code.textContent);
      feedback("copied");
    } catch {
      feedback("failed");
    }
  });
})();
