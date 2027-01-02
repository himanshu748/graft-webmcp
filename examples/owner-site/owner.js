// Owner-written integration. Graft generated the contracts in graft-adapter.js
// and its inlined runtime drives every read-only tool against this live DOM, so
// none of them need handler code here. What remains is the one write action the
// review gate held, which the owner bound by hand on purpose.
import { graftManifest, registerGraftTools } from "./graft-adapter.js";

const status = document.getElementById("owner-tool-status");
const cartItems = [];

const products = () => [...document.querySelectorAll("article.product")];

function readProduct(article) {
  const text = (selector) => article.querySelector(selector)?.textContent?.trim() ?? "";
  return {
    id: article.getAttribute("data-product-id") ?? "",
    title: text("[itemprop='name']"),
    category: text("[itemprop='category']"),
    description: text("[itemprop='description']"),
    price: text("[itemprop='price']"),
    availability: text("[itemprop='availability']"),
  };
}

function ok(message, data) {
  return { content: [{ type: "text", text: message }], ...(data ? { structuredContent: data } : {}) };
}

/** Search genuinely filters the page, so the human watching sees it happen. */
function applyFilter(query, category, inStock) {
  const needle = (query ?? "").trim().toLowerCase();
  const wanted = (category ?? "").trim().toLowerCase();
  let shown = 0;
  const matches = [];
  for (const article of products()) {
    const product = readProduct(article);
    const haystack = `${product.title} ${product.description} ${product.category}`.toLowerCase();
    const hit =
      (!needle || haystack.includes(needle)) &&
      (!wanted || wanted === "all" || product.category.toLowerCase() === wanted) &&
      (!inStock || /in stock/i.test(product.availability));
    article.hidden = !hit;
    if (hit) {
      shown += 1;
      matches.push(product);
    }
  }
  return { shown, matches };
}

// Graft held this write candidate for review. The owner read it, decided it was
// correct, and bound a real handler. That decision is the whole point of the
// review gate: Graft proposes, a human ships.
const heldWrite = graftManifest.tools.find((tool) => tool.name === "add_to_demo_cart");

/**
 * One action, two entry points. The person clicking the button and the agent
 * calling the tool run exactly this, so neither can work while the other
 * quietly does not.
 */
function addProductToCart(productId, quantity) {
  const wanted = String(productId ?? "").trim().toLowerCase();
  const article = products().find(
    (node) => node.getAttribute("data-product-id")?.toLowerCase() === wanted,
  );
  if (!article) return { ok: false, message: `No product with id "${productId}".` };

  const product = readProduct(article);
  const count = Math.max(1, Math.min(3, Number(quantity) || 1));
  cartItems.push({ title: product.title, quantity: count });

  document.getElementById("owner-cart-empty")?.remove();
  const li = document.createElement("li");
  li.textContent = `${count} x ${product.title} (${product.price})`;
  document.getElementById("owner-cart-items").append(li);

  const status = document.querySelector("output.cart-status");
  if (status) {
    const total = cartItems.reduce((sum, item) => sum + item.quantity, 0);
    status.textContent = `${total} item${total === 1 ? "" : "s"} in the cart. Last added: ${count} x ${product.title}.`;
  }
  article.scrollIntoView({ block: "center" });

  return { ok: true, message: `Added ${count} x ${product.title} to the cart.`, product, count };
}

async function addToCart(args) {
  const result = addProductToCart(args?.product_id, args?.quantity);
  if (!result.ok) return ok(result.message);
  return ok(result.message, { cart: cartItems, itemCount: cartItems.length });
}

async function boot() {
  // No handler map: the read-only contracts run on the bundled runtime.
  const report = await registerGraftTools();
  const adapterCount = report.registered.length;
  const context = document.modelContext ?? navigator.modelContext;
  let writeRegistered = false;

  if (heldWrite && context) {
    // The reviewed contract ships as written. Re-declaring it by hand is how a
    // shipped tool quietly stops matching what was reviewed.
    await context.registerTool(
      {
        name: heldWrite.name,
        description: heldWrite.description,
        inputSchema: heldWrite.inputSchema,
        annotations: {
          readOnlyHint: false,
          untrustedContentHint: true,
          ...heldWrite.annotations,
          consequentialHint: heldWrite.annotations?.consequentialHint ?? true,
        },
        execute: addToCart,
      },
      {},
    );
    report.registered.push(heldWrite.name);
    writeRegistered = true;
  }

  const live = context ? (await context.getTools()).length : 0;
  status.textContent =
    live > 0
      ? `${live} WebMCP tools live: ${report.registered.join(", ")}. ${adapterCount} registered from the Graft adapter${writeRegistered ? ", plus 1 owner-bound write" : ""}.`
      : "WebMCP is not available in this browser, so no tools registered.";
  if (report.missingHandlers.length > 0) {
    status.textContent += ` Missing handlers: ${report.missingHandlers.join(", ")}.`;
  }
}

// Both forms belong to the owner, so they stay usable by people.
document.querySelector("form.cart-form")?.addEventListener("submit", (event) => {
  event.preventDefault();
  const data = new FormData(event.currentTarget);
  const result = addProductToCart(data.get("product_id"), data.get("quantity"));
  if (!result.ok) {
    const status = document.querySelector("output.cart-status");
    if (status) status.textContent = "Choose a device first.";
  }
});

document.querySelector("form.search-grid")?.addEventListener("submit", (event) => {
  event.preventDefault();
  const data = new FormData(event.currentTarget);
  applyFilter(
    String(data.get("query") ?? ""),
    String(data.get("category") ?? ""),
    data.get("in_stock") !== null,
  );
});

boot().catch((error) => {
  status.textContent = `Adapter failed to register: ${error.message}`;
});
