const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

function freshRequire(modulePath) {
  delete require.cache[require.resolve(modulePath)];
  return require(modulePath);
}

test("shipping policy is enforced before persisting a new order", async (t) => {
  process.env.SUPABASE_URL = "https://example.supabase.co";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role";

  const validSettings = { minimumAmount: 50, cost: 11.4 };
  const submit = (customer = {}) => ({
    httpMethod: "POST",
    body: JSON.stringify({
      items: [{ sku: "test", quantity: 1 }],
      shippingAmount: 0,
      totalAmount: 0,
      customer: {
        name: "Buyer", email: "buyer@example.com", phone: "+34123456789",
        address: "Carrer Major 1", city: "Viladrau", postalCode: "17406",
        country: "Espanya", ...customer,
      },
    }),
  });
  let price;
  let settings;
  let inserts;
  const readFileSync = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (file, ...args) => {
    switch (path.basename(String(file))) {
      case "products.json":
        return JSON.stringify({ list: [{
          slug: "test", name: "Test", variants: [{ sku: "test", label: "Test", price, vatRate: 0.21 }],
        }] });
      case "shopSettings.json":
        return JSON.stringify({ shipping: settings });
      default:
        return readFileSync(file, ...args);
    }
  });
  t.mock.method(global, "fetch", async (url, options) => {
    if (url.includes("/rest/v1/orders?select=*")) {
      inserts.push(JSON.parse(options.body));
      return { ok: true, json: async () => [{ id: "order-1" }] };
    }
    assert.ok(url.includes("/rest/v1/order_items"), url);
    return { ok: true };
  });
  const { handler } = freshRequire("../netlify/functions/create-order.js");

  for (const [amount, fee, isPickup] of [
    [18, 11.4, false], [49.99, 11.4, false], [50, 11.4, false],
    [50.01, 0, false], [18, 0, true], [50, 0, true], [50.01, 0, true],
  ]) {
    await t.test(`${isPickup ? "pickup" : "delivery"} at €${amount} charges €${fee}`, async () => {
      price = amount;
      settings = validSettings;
      inserts = [];
      const response = await handler(submit(isPickup
        ? { isPickup: "on", pickupStore: "Viladrau" }
        : {}));
      assert.equal(response.statusCode, 200);
      assert.equal(inserts.length, 1);
      const total = Number((amount + fee).toFixed(2));
      assert.equal(inserts[0].subtotal_amount, amount);
      assert.equal(inserts[0].shipping_amount, fee);
      assert.equal(inserts[0].total_amount, total);
      assert.equal(inserts[0].fulfillment_method, isPickup ? "pickup" : "shipping");
      assert.equal(JSON.parse(response.body).order.totalAmount, total);
    });
  }

  for (const [label, invalid] of [
    ["missing shipping settings", undefined],
    ["missing fee", { minimumAmount: 50 }],
    ["zero fee", { ...validSettings, cost: 0 }],
    ["negative fee", { ...validSettings, cost: -11.4 }],
    ["non-numeric fee", { ...validSettings, cost: "invalid" }],
    ["fractional cent fee", { ...validSettings, cost: 0.001 }],
    ["missing cutoff", { cost: 11.4 }],
    ["zero cutoff", { ...validSettings, minimumAmount: 0 }],
    ["null cutoff", { ...validSettings, minimumAmount: null }],
  ]) {
    await t.test(`${label} blocks order creation`, async () => {
      price = 18;
      settings = invalid;
      inserts = [];
      const response = await handler(submit());
      assert.equal(response.statusCode, 500);
      assert.equal(inserts.length, 0);
    });
  }
});

test("create-order handler stores pickup fulfillment fields", async () => {
  process.env.SUPABASE_URL = "https://example.supabase.co";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role";

  const originalFetch = global.fetch;
  const fetchCalls = [];
  global.fetch = async (url, options = {}) => {
    fetchCalls.push({ url, options });

    if (String(url).includes("/rest/v1/orders?select=*")) {
      return {
        ok: true,
        json: async () => [
          {
            id: "order-pickup-1",
            public_order_code: "CV-TEST-PICKUP",
            status: "pending_payment",
            payment_status: "pending",
            currency: "EUR",
          },
        ],
      };
    }

    if (String(url).includes("/rest/v1/order_items")) {
      return {
        ok: true,
        json: async () => null,
      };
    }

    throw new Error(`Unexpected fetch call: ${url}`);
  };

  try {
    const mod = freshRequire("../netlify/functions/create-order.js");
    const response = await mod.handler({
      httpMethod: "POST",
      body: JSON.stringify({
        items: [{ sku: "se010", quantity: 2 }],
        customer: {
          name: "Buyer",
          email: "buyer@example.com",
          phone: "+34123456789",
          country: "Espanya",
          address: "Carrer Major 1",
          city: "Viladrau",
          postalCode: "17406",
          isPickup: "on",
          pickupStore: "Barcelona",
          notes: "Pickup after 5pm",
        },
      }),
    });

    assert.equal(response.statusCode, 200);
    const orderInsertPayload = JSON.parse(fetchCalls[0].options.body);
    assert.equal(orderInsertPayload.fulfillment_method, "pickup");
    assert.equal(orderInsertPayload.pickup_store, "Barcelona");
    assert.equal(orderInsertPayload.shipping_amount, 0);
    assert.deepEqual(orderInsertPayload.shipping_address_json, {
      address_line_1: "Carrer Major 1",
      city: "Viladrau",
      postal_code: "17406",
      country: "Espanya",
    });

    const orderItemsPayload = JSON.parse(fetchCalls[1].options.body);
    assert.equal(orderItemsPayload[0].sku, "se010");
  } finally {
    global.fetch = originalFetch;
  }
});

test("create-order handler rejects invalid pickup store", async () => {
  process.env.SUPABASE_URL = "https://example.supabase.co";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role";

  const originalFetch = global.fetch;
  global.fetch = async () => {
    throw new Error("Fetch should not be called for invalid payloads");
  };

  try {
    const mod = freshRequire("../netlify/functions/create-order.js");
    const response = await mod.handler({
      httpMethod: "POST",
      body: JSON.stringify({
        items: [{ sku: "castanya-viladrau-torrada-250", quantity: 1 }],
        customer: {
          name: "Buyer",
          email: "buyer@example.com",
          phone: "+34123456789",
          country: "Espanya",
          address: "Carrer Major 1",
          city: "Viladrau",
          postalCode: "17406",
          isPickup: "on",
          pickupStore: "Madrid",
        },
      }),
    });

    assert.equal(response.statusCode, 400);
    const body = JSON.parse(response.body);
    assert.equal(body.details, "Invalid pickup store");
  } finally {
    global.fetch = originalFetch;
  }
});

test("create-order handler charges the configured shipping fee for shipping orders below the minimum", async () => {
  process.env.SUPABASE_URL = "https://example.supabase.co";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role";

  const originalFetch = global.fetch;
  const fetchCalls = [];
  global.fetch = async (url, options = {}) => {
    fetchCalls.push({ url, options });

    if (String(url).includes("/rest/v1/orders?select=*")) {
      return {
        ok: true,
        json: async () => [
          {
            id: "order-shipping-1",
            public_order_code: "CV-TEST-SHIPPING",
            status: "pending_payment",
            payment_status: "pending",
            currency: "EUR",
          },
        ],
      };
    }

    if (String(url).includes("/rest/v1/order_items")) {
      return {
        ok: true,
        json: async () => null,
      };
    }

    throw new Error(`Unexpected fetch call: ${url}`);
  };

  try {
    const mod = freshRequire("../netlify/functions/create-order.js");
    const response = await mod.handler({
      httpMethod: "POST",
      body: JSON.stringify({
        items: [{ sku: "br010", quantity: 1 }],
        customer: {
          name: "Buyer",
          email: "buyer@example.com",
          phone: "+34123456789",
          country: "Espanya",
          address: "Carrer Major 1",
          city: "Viladrau",
          postalCode: "17406",
        },
      }),
    });

    assert.equal(response.statusCode, 200);
    const body = JSON.parse(response.body);
    assert.equal(body.order.subtotalAmount, 8.09);
    assert.equal(body.order.shippingAmount, 11.4);
    assert.equal(body.order.totalAmount, 19.49);

    const orderInsertPayload = JSON.parse(fetchCalls[0].options.body);
    assert.equal(orderInsertPayload.fulfillment_method, "shipping");
    assert.equal(orderInsertPayload.shipping_amount, 11.4);
    assert.equal(orderInsertPayload.total_amount, 19.49);
  } finally {
    global.fetch = originalFetch;
  }
});

test("create-order handler rejects SKUs flagged out of stock", async () => {
  process.env.SUPABASE_URL = "https://example.supabase.co";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role";

  const fs = require("node:fs");
  const path = require("node:path");
  const productsPath = path.join(
    process.cwd(),
    "src",
    "_data",
    "products.json",
  );

  // Pin a fixture so the assertion does not depend on which real products
  // happen to be flagged in the CMS at the time the suite runs.
  const savedProducts = fs.readFileSync(productsPath, "utf8");
  fs.writeFileSync(
    productsPath,
    JSON.stringify({
      list: [
        {
          slug: "test-product",
          name: "Test product",
          currency: "EUR",
          image: "/assets/images/products/test.png",
          outOfStock: false,
          variants: [
            { sku: "in-stock-1", label: "In stock", price: 5, outOfStock: false },
            { sku: "sold-out-1", label: "Sold out", price: 5, outOfStock: true },
          ],
        },
      ],
    }),
    "utf8",
  );

  const originalFetch = global.fetch;
  global.fetch = async () => {
    throw new Error("Fetch should not be called when an item is out of stock");
  };

  try {
    const mod = freshRequire("../netlify/functions/create-order.js");
    const response = await mod.handler({
      httpMethod: "POST",
      body: JSON.stringify({
        items: [
          { sku: "in-stock-1", quantity: 1 },
          { sku: "sold-out-1", quantity: 1 },
        ],
        customer: {
          name: "Buyer",
          email: "buyer@example.com",
          phone: "+34123456789",
          country: "Espanya",
          address: "Carrer Major 1",
          city: "Viladrau",
          postalCode: "17406",
        },
      }),
    });

    assert.equal(response.statusCode, 409);
    const body = JSON.parse(response.body);
    assert.equal(body.code, "out_of_stock");
    assert.deepEqual(body.skus, ["sold-out-1"]);
  } finally {
    fs.writeFileSync(productsPath, savedProducts, "utf8");
    global.fetch = originalFetch;
  }
});
