// The two small web pages of the OAuth flow, served by this Worker:
//   /sign-in   email + password (sign in, or create an account)
//   /consent   "Allow <client> to read your company's sales data?"
// Better Auth redirects the browser here with a SIGNED query string (the
// original authorization request plus a signature). The page sends that query
// back as `oauth_query`, so Better Auth can continue exactly that request and
// nothing the page could change.
//
// Security headers: no inline scripts (script-src 'self'), the pages cannot be
// framed (a framed consent button is a clickjacking risk), and no Referer is
// sent (the query string is part of an authorization request).

const SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
};

function page(title: string, body: string): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · Stockroom Sales</title>
<link rel="stylesheet" href="/auth-pages.css">
<script src="/auth-pages.js" defer></script>
</head>
<body>
<main>
<h1>Stockroom Sales</h1>
${body}
<p id="message" role="alert"></p>
</main>
</body>
</html>`;
  return new Response(html, {
    headers: { "Content-Type": "text/html; charset=utf-8", ...SECURITY_HEADERS },
  });
}

export function signInPage(): Response {
  return page(
    "Sign in",
    `<form id="sign-in" data-page="sign-in">
<h2 id="form-title">Sign in</h2>
<label id="name-row" hidden>Your name <input name="name" autocomplete="name" maxlength="100"></label>
<label>Email <input name="email" type="email" autocomplete="email" required maxlength="254"></label>
<label>Password <input name="password" type="password" autocomplete="current-password" required minlength="10" maxlength="128"></label>
<button type="submit" id="submit">Sign in</button>
<button type="button" id="toggle" class="link">New here? Create an account</button>
</form>`,
  );
}

export function consentPage(): Response {
  return page(
    "Allow access",
    `<section id="consent" data-page="consent">
<h2>Allow access?</h2>
<p>The app <strong id="client"></strong> wants to use Stockroom Sales as you: <em>read</em> your company's sales data (customers, products, orders) and its database design. It cannot change any data.</p>
<p>Requested scopes: <code id="scopes"></code></p>
<p class="who">Signed in as <strong id="who">…</strong>. <button type="button" class="link switch-account">Use a different account</button></p>
<button type="button" id="allow">Allow</button>
<button type="button" id="deny" class="secondary">Deny</button>
</section>`,
  );
}

// Step 07: shown after sign-in to someone who belongs to more than one
// company. The list comes from Better Auth (only the user's own companies);
// choosing one calls Better Auth's set-active (which checks the membership)
// and then continues the SAME signed authorization request.
export function chooseCompanyPage(): Response {
  return page(
    "Choose a company",
    `<form id="choose-company" data-page="choose-company">
<h2>Which company?</h2>
<p>This connection will work in ONE company. To work in another later, disconnect and reconnect.</p>
<div id="companies"></div>
<p class="who">Signed in as <strong id="who">…</strong>. <button type="button" class="link switch-account">Use a different account</button></p>
<button type="submit" id="continue">Continue</button>
</form>`,
  );
}

const CSS = `body{font-family:system-ui,sans-serif;background:#f6f7f9;color:#1d2330;margin:0}
main{max-width:26rem;margin:4rem auto;background:#fff;padding:2rem;border-radius:12px;box-shadow:0 2px 12px rgba(0,0,0,.08)}
h1{font-size:1.1rem;color:#555;margin:0 0 1rem}h2{margin:0 0 1rem}
label{display:block;margin:.75rem 0}input{display:block;width:100%;box-sizing:border-box;padding:.5rem;margin-top:.25rem;font:inherit}
button{font:inherit;padding:.55rem 1rem;margin:.75rem .5rem 0 0;border-radius:8px;border:0;background:#2456d6;color:#fff;cursor:pointer}
button.secondary{background:#e3e6ec;color:#1d2330}button.link{background:none;color:#2456d6;padding:0}
#message{color:#b3261e;min-height:1.2em}code{word-break:break-all}`;

// Plain browser JavaScript (no framework, no bundling). It only ever sends the
// signed query back; it never builds OAuth parameters itself. Untrusted text
// (client id, scopes) is shown with textContent, never as HTML.
const SCRIPT = `"use strict";
(function () {
  var query = window.location.search.replace(/^\\?/, "");
  var message = document.getElementById("message");
  function show(text) { message.textContent = text; }
  async function post(path, body) {
    var response = await fetch("/api/auth" + path, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", "Accept": "application/json" },
      body: JSON.stringify(Object.assign({}, body, query ? { oauth_query: query } : {}))
    });
    var data = await response.json().catch(function () { return {}; });
    if (data && data.redirect && typeof data.url === "string") { window.location.assign(data.url); return; }
    if (!response.ok) { show((data && data.message) || "Something went wrong (HTTP " + response.status + ")."); return; }
    show("Done. You can close this window.");
  }

  var form = document.getElementById("sign-in");
  if (form) {
    var signUp = false;
    document.getElementById("toggle").addEventListener("click", function () {
      signUp = !signUp;
      document.getElementById("name-row").hidden = !signUp;
      document.getElementById("form-title").textContent = signUp ? "Create an account" : "Sign in";
      document.getElementById("submit").textContent = signUp ? "Create account" : "Sign in";
      this.textContent = signUp ? "Already have an account? Sign in" : "New here? Create an account";
    });
    form.addEventListener("submit", function (event) {
      event.preventDefault();
      show("");
      var data = new FormData(form);
      var body = { email: String(data.get("email")), password: String(data.get("password")) };
      if (signUp) { body.name = String(data.get("name") || "").trim() || "Stockroom user"; }
      post(signUp ? "/sign-up/email" : "/sign-in/email", body).catch(function () { show("Network error. Try again."); });
    });
  }

  // Step 07: the browser may still be signed in as someone else (for example
  // the account used to connect Claude). Show who is signed in, and let the
  // person sign out and continue THIS authorization as another account.
  var who = document.getElementById("who");
  if (who) {
    fetch("/api/auth/get-session", { credentials: "same-origin", headers: { "Accept": "application/json" } })
      .then(function (r) { return r.json(); })
      .then(function (data) {
        var user = data && data.user;
        who.textContent = user ? (user.name + " <" + user.email + ">") : "nobody";
      })
      .catch(function () { who.textContent = "(unknown)"; });
  }
  Array.prototype.forEach.call(document.querySelectorAll(".switch-account"), function (button) {
    button.addEventListener("click", async function () {
      show("");
      var r = await fetch("/api/auth/sign-out", {
        method: "POST", credentials: "same-origin",
        headers: { "Content-Type": "application/json", "Accept": "application/json" },
        body: "{}"
      }).catch(function () { return null; });
      if (!r || !r.ok) { show("Could not sign out. Try again."); return; }
      // Same signed authorization request, now on the sign-in page.
      window.location.assign("/sign-in" + (query ? "?" + query : ""));
    });
  });

  var chooser = document.getElementById("choose-company");
  if (chooser) {
    var list = document.getElementById("companies");
    fetch("/api/auth/organization/list", { credentials: "same-origin", headers: { "Accept": "application/json" } })
      .then(function (r) { return r.json(); })
      .then(function (orgs) {
        (Array.isArray(orgs) ? orgs : []).forEach(function (org, i) {
          var label = document.createElement("label");
          var input = document.createElement("input");
          input.type = "radio"; input.name = "org"; input.value = org.id; input.checked = i === 0;
          input.style.display = "inline"; input.style.width = "auto"; input.style.marginRight = ".5rem";
          label.appendChild(input);
          label.appendChild(document.createTextNode(org.name));
          list.appendChild(label);
        });
      })
      .catch(function () { show("Could not load your companies. Reload the page."); });
    chooser.addEventListener("submit", async function (event) {
      event.preventDefault();
      show("");
      var picked = chooser.querySelector("input[name=org]:checked");
      if (!picked) { show("Choose a company."); return; }
      var r = await fetch("/api/auth/organization/set-active", {
        method: "POST", credentials: "same-origin",
        headers: { "Content-Type": "application/json", "Accept": "application/json" },
        body: JSON.stringify({ organizationId: picked.value })
      }).catch(function () { return null; });
      if (!r || !r.ok) { show("Could not choose that company. Try again."); return; }
      post("/oauth2/continue", { postLogin: true }).catch(function () { show("Network error. Try again."); });
    });
  }

  var consent = document.getElementById("consent");
  if (consent) {
    var params = new URLSearchParams(query);
    document.getElementById("client").textContent = params.get("client_id") || "unknown app";
    document.getElementById("scopes").textContent = params.get("scope") || "(none)";
    function decide(accept) {
      post("/oauth2/consent", { accept: accept }).catch(function () { show("Network error. Try again."); });
    }
    document.getElementById("allow").addEventListener("click", function () { decide(true); });
    document.getElementById("deny").addEventListener("click", function () { decide(false); });
  }
})();
`;

export function pageAsset(pathname: string): Response | null {
  if (pathname === "/auth-pages.js") {
    return new Response(SCRIPT, {
      headers: { "Content-Type": "text/javascript; charset=utf-8", ...SECURITY_HEADERS },
    });
  }
  if (pathname === "/auth-pages.css") {
    return new Response(CSS, {
      headers: { "Content-Type": "text/css; charset=utf-8", ...SECURITY_HEADERS },
    });
  }
  return null;
}
