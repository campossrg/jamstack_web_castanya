const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { webcrypto } = require("node:crypto");

const source = fs.readFileSync(
  path.join(__dirname, "../src/assets/js/main.js"),
  "utf8",
);

function checkoutHarness() {
  let submit;
  let fields;
  let session;
  const cart = { items: [{ sku: "test", unitPrice: 18, quantity: 1 }] };
  const created = [];
  const paid = [];
  const checkoutMessage = { dataset: {} };
  const context = {
    window: { crypto: webcrypto },
    TextEncoder,
    cart,
    checkoutForm: {
      addEventListener(event, handler) {
        assert.equal(event, "submit");
        submit = handler;
      },
    },
    checkoutMessage,
    checkoutSubmitButton: null,
    FormData: class {
      entries() { return Object.entries(fields); }
    },
    readCart: () => cart,
    getCheckoutValidationError: () => null,
    isItemOutOfStock: () => false,
    saveCheckoutDraft() {},
    renderCartPage() {},
    readCheckoutSession: () => session,
    clearCheckoutSession: () => { session = null; },
    saveCheckoutSession: (order) => { session = order; },
    pageLang: "en",
    shippingMinimumAmount: 50,
    shippingCost: 11.4,
    async createOrder({ customer }) {
      created.push(customer);
      return { id: created.length, publicOrderCode: `CV-${created.length}` };
    },
    async initiatePayment({ orderId }) {
      paid.push(orderId);
      return { status: 503 }; // Leave the checkout in place so payment can be retried.
    },
    t: { checkoutPaymentUnavailable: "Payment unavailable" },
  };

  const start = source.indexOf('checkoutForm?.addEventListener("submit"');
  const end = source.indexOf("      fillCheckoutDraft();", start);
  const helpers = source.slice(
    source.indexOf("const buildCartFingerprint"),
    source.indexOf("const isValidEmail"),
  );
  vm.runInNewContext(helpers + source.slice(start, end), context);

  return {
    cart, created, paid, context,
    seedLegacySession: () => {
      session = {
        orderId: 99,
        publicOrderCode: "CV-99",
        cartFingerprint: "test:1:18",
        customerEmail: "buyer@example.com",
        paymentMethod: "card",
      };
    },
    async checkout(changes = {}) {
      fields = { email: "buyer@example.com", ...changes };
      await submit({ preventDefault() {} });
      assert.equal(checkoutMessage.textContent, "Payment unavailable");
    },
  };
}

test("checkout retries use a fresh order when pickup, store or delivery address changes", async () => {
  const h = checkoutHarness();
  await h.checkout({ isPickup: "on", pickupStore: "Viladrau" });
  await h.checkout({ isPickup: "on", pickupStore: "Viladrau" });
  await h.checkout({ isPickup: "on", pickupStore: "Barcelona" });
  await h.checkout({ address: "Carrer Major 1" });
  await h.checkout({ address: "Carrer Major 2" });
  await h.checkout({ isPickup: "on", pickupStore: "Viladrau" });

  assert.deepEqual(h.paid, [1, 1, 2, 3, 4, 5]);
  assert.equal(h.created[2].isPickup, "");
  assert.equal(h.created[2].pickupStore, "");
});

test("checkout does not reuse legacy sessions or orders with changed prices or shipping fees", async () => {
  const h = checkoutHarness();
  h.seedLegacySession();
  await h.checkout();
  h.cart.items[0].unitPrice = 51;
  await h.checkout();
  h.context.shippingCost = 12;
  await h.checkout();

  assert.deepEqual(h.paid, [1, 2, 3]);
});
