// Try what a hostile manuscript would need, then report through the title.
const blocked = new Set();
document.addEventListener("securitypolicyviolation", (event) => blocked.add(event.effectiveDirective));
window.ran = {};

const inline = document.createElement("script");
inline.textContent = "window.ran.inline = true";
document.body.append(inline);

const handler = document.createElement("div");
handler.innerHTML = '<img src="data:," onerror="window.ran.handler = true">';
document.body.append(handler);

try { (0, eval)("window.ran.eval = true"); } catch { /* refused */ }

const base = document.createElement("base");
base.href = "https://example.invalid/";
document.head.append(base);
if (document.baseURI === base.href) window.ran.base = true;
base.remove();

const image = new Image();
image.src = "http://127.0.0.1:9/image.png";
fetch("http://127.0.0.1:9/").catch(() => undefined);

const sink = document.createElement("iframe");
sink.name = "sink";
const form = document.createElement("form");
form.action = "http://127.0.0.1:9/";
form.target = "sink";
document.body.append(sink, form);
form.submit();

setTimeout(() => {
  document.title = JSON.stringify({ ran: Object.keys(window.ran).sort(), blocked: [...blocked].sort() });
}, 1500);
