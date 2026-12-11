// The two small web pages of the OAuth flow, served by this Worker:
//   /sign-in   passkey (sign in, or create an account with a new passkey)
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
<title>${title} · Stockroom Inventory</title>
<link rel="stylesheet" href="/auth-pages.css">
<script src="/auth-pages.js" defer></script>
</head>
<body>
<main>
<h1>Stockroom Inventory</h1>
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
    `<section id="sign-in" data-page="sign-in">
<h2>Sign in</h2>
<p>Use the passkey you created for Stockroom on this device or in your password manager.</p>
<button type="button" id="passkey-sign-in">Sign in with a passkey</button>
</section>
<form id="sign-up" data-page="sign-up" hidden>
<h2>Create an account</h2>
<p>You will create a passkey on this device. No password is used.</p>
<label>Your name <input name="name" autocomplete="name" required maxlength="100"></label>
<label>Email <input name="email" type="email" autocomplete="email" required maxlength="254"></label>
<button type="submit" id="create-account">Create account with a passkey</button>
</form>
<button type="button" id="toggle" class="link">New here? Create an account</button>
<p><button type="button" id="recovery-open" class="link">Lost every passkey? Use a recovery code</button></p>
<form id="recovery" hidden>
<h2>Recover your account</h2>
<p>Enter your email and one unused recovery code. Each code works once.</p>
<label>Email <input name="email" type="email" autocomplete="email" required maxlength="254"></label>
<label>Recovery code <input name="code" autocomplete="one-time-code" required maxlength="32" spellcheck="false"></label>
<button type="submit">Use recovery code</button>
</form>
<section id="replace" hidden>
<h2>Add a new passkey</h2>
<p>You are signed in with a recovery code. Add a passkey for this device now, so you can sign in without a code next time.</p>
<button type="button" id="replace-passkey">Add a new passkey</button>
</section>`,
  );
}

// Signed-in page: makes new recovery codes. Each code is shown once and never stored.
export function recoveryCodesPage(): Response {
  return page(
    "Recovery codes",
    `<section data-page="recovery-codes">
<h2>Recovery codes</h2>
<p>Recovery codes let you sign in if you lose every passkey. Each code works once. Making new codes stops all older codes from working.</p>
<p>Keep them private, for example in a password manager or a printed copy in a safe place. Anyone with a code can sign in as you.</p>
<p><button type="button" id="generate-codes">Make new recovery codes</button></p>
<ol id="codes-list" aria-label="Recovery codes"></ol>
</section>`,
  );
}

export function consentPage(): Response {
  return page(
    "Allow access",
    `<section id="consent" data-page="consent">
<h2>Allow access?</h2>
<p>The app <strong id="client"></strong> wants to use Stockroom Inventory as you: <em>read</em> your company's stock, suppliers and purchase orders, and <em>make</em> stock movements and purchase orders only as your role allows.</p>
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
  // Only an address that carries OAuth parameters is an authorization request.
  // A plain sign-in address (or one with unrelated tags such as utm_source) is a
  // direct sign-in, so it finishes normally.
  var OAUTH_KEYS = ["client_id", "response_type", "redirect_uri", "state", "scope", "code_challenge", "code_challenge_method", "resource", "prompt"];
  var rawQuery = window.location.search.replace(/^\\?/, "");
  var rawParams = new URLSearchParams(rawQuery);
  var isOAuthQuery = OAUTH_KEYS.some(function (key) { return rawParams.has(key); });
  var query = isOAuthQuery ? rawQuery : "";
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

  // Passkeys (WebAuthn). The server checks every step; the browser only moves
  // bytes between the server and the authenticator.
  function b64uToBytes(text) {
    var b64 = text.replace(/-/g, "+").replace(/_/g, "/");
    while (b64.length % 4) { b64 += "="; }
    return Uint8Array.from(atob(b64), function (c) { return c.charCodeAt(0); });
  }
  function bytesToB64u(buffer) {
    var bytes = new Uint8Array(buffer);
    var text = "";
    for (var i = 0; i < bytes.length; i++) { text += String.fromCharCode(bytes[i]); }
    return btoa(text).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
  }
  function describeCredential(cred) {
    var r = cred.response;
    var response = { clientDataJSON: bytesToB64u(r.clientDataJSON) };
    if (r.attestationObject) {
      response.attestationObject = bytesToB64u(r.attestationObject);
      response.transports = r.getTransports ? r.getTransports() : [];
    }
    if (r.authenticatorData) {
      response.authenticatorData = bytesToB64u(r.authenticatorData);
      response.signature = bytesToB64u(r.signature);
      response.userHandle = r.userHandle ? bytesToB64u(r.userHandle) : undefined;
    }
    return {
      id: cred.id,
      rawId: bytesToB64u(cred.rawId),
      type: cred.type,
      response: response,
      clientExtensionResults: cred.getClientExtensionResults ? cred.getClientExtensionResults() : {},
      authenticatorAttachment: cred.authenticatorAttachment || undefined
    };
  }
  async function getJson(path) {
    var r = await fetch("/api/auth" + path, { credentials: "same-origin", headers: { "Accept": "application/json" } });
    var data = await r.json().catch(function () { return {}; });
    if (!r.ok) { throw new Error((data && data.message) || "Request failed (HTTP " + r.status + ")."); }
    return data;
  }
  async function postJson(path, body) {
    var r = await fetch("/api/auth" + path, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", "Accept": "application/json" },
      body: JSON.stringify(body)
    });
    var data = await r.json().catch(function () { return {}; });
    if (!r.ok) { throw new Error((data && data.message) || "Request failed (HTTP " + r.status + ")."); }
    return data;
  }
  // After a passkey sign-in, the same signed authorization request continues.
  // Only a complete authorization request can be continued. Without client_id,
  // Better Auth answers with "client_id is required" on its error page. The passkey
  // is already saved at that point, so say so instead of sending the browser there.
  function finish() {
    if (query) {
      var params = new URLSearchParams(query);
      if (params.get("client_id") && params.get("response_type") === "code" && params.get("redirect_uri")) {
        window.location.assign("/api/auth/oauth2/authorize?" + query);
        return;
      }
      show("Your passkey is saved, but this sign-in link is incomplete or invalid. Start the connection again from Claude or ChatGPT. Or open the Stockroom sign-in page with no extra text in the address.");
      return;
    }
    show("Signed in. You can close this window.");
  }

  var recoveryForm = document.getElementById("recovery");
  if (recoveryForm) {
    document.getElementById("recovery-open").addEventListener("click", function () {
      recoveryForm.hidden = !recoveryForm.hidden;
      show("");
    });
    recoveryForm.addEventListener("submit", async function (event) {
      event.preventDefault();
      show("");
      var data = new FormData(recoveryForm);
      try {
        await postJson("/recovery/use-code", { email: String(data.get("email") || ""), code: String(data.get("code") || "") });
        recoveryForm.hidden = true;
        document.getElementById("sign-in").hidden = true;
        document.getElementById("replace").hidden = false;
        show("Signed in with a recovery code. Add a new passkey now.");
      } catch (e) {
        show(e && e.message ? e.message : "Recovery failed. Try again.");
      }
    });
  }
  var replaceButton = document.getElementById("replace-passkey");
  if (replaceButton) {
    replaceButton.addEventListener("click", async function () {
      show("");
      try {
        var options = await getJson("/passkey/generate-register-options");
        var cred = await navigator.credentials.create({ publicKey: {
          challenge: b64uToBytes(options.challenge),
          rp: options.rp,
          user: { id: b64uToBytes(options.user.id), name: options.user.name, displayName: options.user.displayName || options.user.name },
          pubKeyCredParams: options.pubKeyCredParams,
          authenticatorSelection: options.authenticatorSelection,
          excludeCredentials: (options.excludeCredentials || []).map(function (c) { return { type: "public-key", id: b64uToBytes(c.id) }; }),
          timeout: options.timeout
        } });
        await postJson("/passkey/verify-registration", { response: describeCredential(cred), name: "Replacement passkey" });
        finish();
      } catch (e) {
        show(e && e.message ? e.message : "Could not add the passkey. Try again.");
      }
    });
  }

  var generateButton = document.getElementById("generate-codes");
  if (generateButton) {
    generateButton.addEventListener("click", async function () {
      show("");
      try {
        var r = await fetch("/api/auth/recovery/generate-codes", { method: "POST", credentials: "same-origin", headers: { "Accept": "application/json" } });
        var data = await r.json().catch(function () { return {}; });
        if (!r.ok) { throw new Error((data && data.message) || "Sign in first, then make codes."); }
        var list = document.getElementById("codes-list");
        list.textContent = "";
        data.codes.forEach(function (code) {
          var item = document.createElement("li");
          item.textContent = code;
          list.appendChild(item);
        });
        show("Save these codes now. They are shown only once.");
      } catch (e) {
        show(e && e.message ? e.message : "Could not make codes. Try again.");
      }
    });
  }

  var signUpForm = document.getElementById("sign-up");
  var signInSection = document.getElementById("sign-in");
  if (signUpForm && signInSection) {
    document.getElementById("toggle").addEventListener("click", function () {
      var creating = signUpForm.hidden;
      signUpForm.hidden = !creating;
      signInSection.hidden = creating;
      this.textContent = creating ? "Already have a passkey? Sign in" : "New here? Create an account";
      show("");
    });
    signUpForm.addEventListener("submit", async function (event) {
      event.preventDefault();
      show("");
      var data = new FormData(signUpForm);
      var details = JSON.stringify({ email: String(data.get("email") || ""), name: String(data.get("name") || "") });
      try {
        var options = await getJson("/passkey/generate-register-options?context=" + encodeURIComponent(details));
        var cred = await navigator.credentials.create({ publicKey: {
          challenge: b64uToBytes(options.challenge),
          rp: options.rp,
          user: { id: b64uToBytes(options.user.id), name: options.user.name, displayName: options.user.displayName || options.user.name },
          pubKeyCredParams: options.pubKeyCredParams,
          authenticatorSelection: options.authenticatorSelection,
          excludeCredentials: (options.excludeCredentials || []).map(function (c) { return { type: "public-key", id: b64uToBytes(c.id) }; }),
          timeout: options.timeout
        } });
        await postJson("/passkey/verify-registration", { response: describeCredential(cred), name: "This device", createSession: true });
        finish();
      } catch (e) {
        show(e && e.message ? e.message : "Could not create the passkey. Try again.");
      }
    });
    document.getElementById("passkey-sign-in").addEventListener("click", async function () {
      show("");
      try {
        var options = await getJson("/passkey/generate-authenticate-options");
        var cred = await navigator.credentials.get({ publicKey: {
          challenge: b64uToBytes(options.challenge),
          rpId: options.rpId,
          timeout: options.timeout,
          userVerification: options.userVerification || "required",
          allowCredentials: (options.allowCredentials || []).map(function (c) { return { type: "public-key", id: b64uToBytes(c.id) }; })
        } });
        await postJson("/passkey/verify-authentication", { response: describeCredential(cred) });
        finish();
      } catch (e) {
        show(e && e.message ? e.message : "Sign-in with a passkey failed. Try again.");
      }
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
    var me = "";
    var ROLE_NAMES = { admin: "Manager", member: "Staff", owner: "Owner" };
    // The role of THIS person in one company, read from Better Auth (it checks the membership).
    function roleFor(orgId) {
      return fetch("/api/auth/organization/get-full-organization?organizationId=" + encodeURIComponent(orgId), { credentials: "same-origin", headers: { "Accept": "application/json" } })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (full) {
          var members = full && Array.isArray(full.members) ? full.members : [];
          var mine = members.filter(function (m) { return m.userId === me; })[0];
          return mine ? (ROLE_NAMES[mine.role] || mine.role) : "role not shown";
        })
        .catch(function () { return "role not shown"; });
    }
    fetch("/api/auth/get-session", { credentials: "same-origin", headers: { "Accept": "application/json" } })
      .then(function (r) { return r.json(); })
      .then(function (s) {
        me = s && s.user ? s.user.id : "";
        return fetch("/api/auth/organization/list", { credentials: "same-origin", headers: { "Accept": "application/json" } });
      })
      .then(function (r) { return r.json(); })
      .then(function (orgs) {
        var items = Array.isArray(orgs) ? orgs : [];
        return Promise.all(items.map(function (org) {
          return roleFor(org.id).then(function (role) { return { org: org, role: role }; });
        }));
      })
      .then(function (rows) {
        rows.forEach(function (row) {
          var label = document.createElement("label");
          var input = document.createElement("input");
          input.type = "radio"; input.name = "org"; input.value = row.org.id;
          // Nothing is pre-selected: the person must choose a company explicitly.
          input.checked = false;
          input.style.display = "inline"; input.style.width = "auto"; input.style.marginRight = ".5rem";
          label.appendChild(input);
          // Name, role and a short stable ID, so two companies with the same name can be told apart.
          label.appendChild(document.createTextNode(row.org.name + " (" + row.role + ", ID ends " + String(row.org.id).slice(-6) + ")"));
          list.appendChild(label);
        });
        if (rows.length === 0) show("You do not belong to any company.");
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
