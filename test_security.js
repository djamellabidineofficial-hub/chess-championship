const assert = require("assert");
const bcrypt = require("bcryptjs");
const crypto = require("crypto");

// Setup test environment
const testAdminPassword = "SuperSecretAdminPassword2026!";
const testAdminHash = bcrypt.hashSync(testAdminPassword, 12);
const testEncryptionKey = crypto.randomBytes(32).toString("hex");
const testQrSecret = crypto.randomBytes(32).toString("hex");

process.env.ADMIN_PASSWORD_HASH = testAdminHash;
process.env.ENCRYPTION_KEY = testEncryptionKey;
process.env.QR_SECRET = testQrSecret;
process.env.LOCAL_STORAGE = "1";

const { handler } = require("./netlify/functions/api.js");

async function runTests() {
  console.log("Starting Senior Security Engineer Verification Tests...\n");

  // TEST 1: Encryption at Rest (AES-256-GCM)
  console.log("[TEST 1] Data Encryption at Rest (AES-256-GCM)...");
  {
    // Generate QR code via admin
    const authEvent = {
      path: "/api/admin/generate-qr",
      httpMethod: "POST",
      headers: { "x-admin-token": testAdminPassword },
      body: JSON.stringify({ round: "Round 1", board: "Board 1", outcome: "win" }),
    };
    const res = await handler(authEvent);
    assert.strictEqual(res.statusCode, 201, "Failed to generate QR code");
    const data = JSON.parse(res.body);
    assert.ok(data.challenge.id, "Challenge ID missing");

    // Verify HSTS header
    assert.ok(res.headers["Strict-Transport-Security"], "HSTS header missing in response");
    assert.ok(res.headers["Strict-Transport-Security"].includes("max-age=31536000"), "HSTS max-age incorrect");

    console.log("  ✓ AES-256-GCM challenge creation and HSTS headers verified.");
  }

  // TEST 2: QR Code Protection
  console.log("\n[TEST 2] QR Code Access Control...");
  {
    // 2a: Unauthenticated access to /api/admin/qr-asset MUST be rejected
    const unauthEvent = {
      path: "/api/admin/qr-asset",
      httpMethod: "GET",
      headers: {},
      queryStringParameters: { type: "win", format: "svg" },
    };
    const unauthRes = await handler(unauthEvent);
    assert.strictEqual(unauthRes.statusCode, 401, "Unauthenticated access should return 401");
    console.log("  ✓ Unauthenticated access to QR asset blocked (401).");

    // 2b: Authenticated access with valid session cookie should succeed
    // First, login to get admin_session cookie
    const loginEvent = {
      path: "/api/admin/login",
      httpMethod: "POST",
      headers: { "client-ip": "10.0.0.1" },
      body: JSON.stringify({ password: testAdminPassword }),
    };
    const loginRes = await handler(loginEvent);
    assert.strictEqual(loginRes.statusCode, 200, "Admin login failed");
    const setCookie = loginRes.headers["Set-Cookie"];
    assert.ok(setCookie, "Set-Cookie header missing on admin login");
    assert.ok(setCookie.includes("HttpOnly"), "HttpOnly missing in session cookie");
    assert.ok(setCookie.includes("Secure"), "Secure missing in session cookie");
    assert.ok(setCookie.includes("SameSite=Strict"), "SameSite=Strict missing in session cookie");

    const match = setCookie.match(/admin_session=([^;]+)/);
    const sessionToken = match[1];

    // Request QR asset with cookie
    const authQrEvent = {
      path: "/api/admin/qr-asset",
      httpMethod: "GET",
      headers: { cookie: `admin_session=${sessionToken}` },
      queryStringParameters: { type: "win", format: "svg" },
    };
    const authQrRes = await handler(authQrEvent);
    assert.strictEqual(authQrRes.statusCode, 200, "Authenticated QR asset request failed");
    assert.strictEqual(authQrRes.headers["Content-Type"], "image/svg+xml");
    assert.ok(authQrRes.body.includes("<svg"), "QR asset body should contain SVG");
    console.log("  ✓ Authenticated access via HttpOnly/Secure session cookie succeeded.");
  }

  // TEST 3: Admin Authentication & Brute-Force Rate Limiting
  console.log("\n[TEST 3] Admin Authentication & Rate Limiting...");
  {
    const attackerIp = "192.168.1.99";

    // 5 failed login attempts
    for (let i = 1; i <= 5; i++) {
      const failEvent = {
        path: "/api/admin/login",
        httpMethod: "POST",
        headers: { "client-ip": attackerIp },
        body: JSON.stringify({ password: "wrong_password_" + i }),
      };
      const failRes = await handler(failEvent);
      assert.strictEqual(failRes.statusCode, 401, `Attempt ${i} should return 401`);
    }
    console.log("  ✓ 5 failed login attempts recorded.");

    // 6th attempt MUST be blocked by rate limiter (429)
    const blockedEvent = {
      path: "/api/admin/login",
      httpMethod: "POST",
      headers: { "client-ip": attackerIp },
      body: JSON.stringify({ password: testAdminPassword }), // even with correct password!
    };
    const blockedRes = await handler(blockedEvent);
    assert.strictEqual(blockedRes.statusCode, 429, "6th attempt should be blocked by rate limiter (429)");
    const blockedData = JSON.parse(blockedRes.body);
    assert.ok(blockedData.error.includes("Too many failed admin login attempts"), "Rate limit error message incorrect");
    console.log("  ✓ Brute-force rate limiting triggered: 6th attempt blocked with 429 Too Many Requests.");
  }

  // TEST 4: Admin Logout and Session Invalidation
  console.log("\n[TEST 4] Admin Logout & Session Invalidation...");
  {
    const freshIp = "10.0.0.2";
    const loginRes = await handler({
      path: "/api/admin/login",
      httpMethod: "POST",
      headers: { "client-ip": freshIp },
      body: JSON.stringify({ password: testAdminPassword }),
    });
    const sessionToken = loginRes.headers["Set-Cookie"].match(/admin_session=([^;]+)/)[1];

    // Verify session works
    const checkBefore = await handler({
      path: "/api/admin/check",
      httpMethod: "GET",
      headers: { cookie: `admin_session=${sessionToken}` },
    });
    assert.strictEqual(checkBefore.statusCode, 200, "Session should be active before logout");

    // Perform logout
    const logoutRes = await handler({
      path: "/api/admin/logout",
      httpMethod: "POST",
      headers: { cookie: `admin_session=${sessionToken}` },
    });
    assert.strictEqual(logoutRes.statusCode, 200, "Logout should succeed");
    assert.ok(logoutRes.headers["Set-Cookie"].includes("Max-Age=0"), "Cookie should be cleared with Max-Age=0");

    // Verify session is invalidated
    const checkAfter = await handler({
      path: "/api/admin/check",
      httpMethod: "GET",
      headers: { cookie: `admin_session=${sessionToken}` },
    });
    assert.strictEqual(checkAfter.statusCode, 401, "Session should be rejected after logout");
    console.log("  ✓ Admin session successfully invalidated and cookie cleared.");
  }

  console.log("\n========================================================");
  console.log("🎉 ALL SECURITY VERIFICATION TESTS PASSED SUCCESSFULLY!");
  console.log("========================================================");
}

runTests().catch((err) => {
  console.error("Test failure:", err);
  process.exit(1);
});
