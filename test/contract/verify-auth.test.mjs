// @ts-check
// Contract tests: verify() and authentication (PLAN §6, §10; §11.2 tests 1 and 8).

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { setup, serverCalls, plain, USER } from "../helpers.mjs";

describe("verify()", () => {
	test("returns displayName/icon/accountIdentity, caches auth, makes only the expected requests", async () => {
		const { fake, rt, storage } = setup();
		const res = plain(await rt.verify());
		assert.equal(res.displayName, USER);
		assert.equal(res.icon, `${fake.baseUrl}/themes/icons/favicon-256.png`);
		assert.equal(res.accountIdentity.kind, "identity");
		assert.equal(res.accountIdentity.name, USER);
		assert.equal(res.accountIdentity.username, USER);
		assert.equal(res.accountIdentity.uri, `${fake.baseUrl}/`);
		assert.equal(storage.getItem("auth"), fake.authFor(USER));
		assert.deepEqual(serverCalls(fake), ["GET /", "POST /accounts/ClientLogin", "GET /reader/api/0/user-info"]);
		assert.deepEqual(rt.conditions, []);
		assert.deepEqual(rt.secretLeaks, []);
	});

	test("ClientLogin is a POST with a form body (password never in a URL)", async () => {
		const { fake, rt } = setup();
		await rt.verify();
		const login = fake.requests.find((r) => r.path.endsWith("/accounts/ClientLogin"));
		if (!login) throw new Error("no ClientLogin request");
		assert.equal(login.method, "POST");
		assert.match(login.headers["content-type"], /application\/x-www-form-urlencoded/);
		assert.ok(!login.url.includes("Passwd"));
		for (const r of rt.requests) assert.ok(!r.url.includes("test-api-password"), "password in a URL");
	});

	test("with a label: checks tag/list and names the feed after it", async () => {
		const { fake, rt } = setup({ vars: { label: "Tech" } });
		const res = plain(await rt.verify());
		assert.equal(res.displayName, "Tech");
		assert.ok(serverCalls(fake).includes("GET /reader/api/0/tag/list"));
	});

	test("labels with '/', spaces, non-ASCII, and user tags are accepted", async () => {
		for (const label of ["News/World", "Café Society", "Read Later"]) {
			const { rt } = setup({ vars: { label } });
			await assert.doesNotReject(rt.verify(), label);
		}
	});

	test("an unknown label is rejected", async () => {
		const { rt } = setup({ vars: { label: "Nope" } });
		await assert.rejects(rt.verify(), /No category or label named "Nope"/);
	});

	test("missing credentials are rejected without any request", async () => {
		const { fake, rt } = setup({ vars: { apiPassword: "" } });
		await assert.rejects(rt.verify(), /Enter your FreshRSS username and API password/);
		assert.equal(fake.requests.length, 0);
	});

	test("verify resets sync state and cached tokens", async () => {
		const { rt, storage } = setup();
		storage.setItem("state", '{"1":"0:aaaaaaaa"}');
		storage.setItem("configKey", "x");
		storage.setItem("actionToken", "stale");
		await rt.verify();
		assert.equal(storage.getItem("state"), null);
		assert.equal(storage.getItem("configKey"), null);
		assert.equal(storage.getItem("actionToken"), null);
	});

	test("works for a sub-path install entered as the web UI address", async () => {
		const { rt } = setup({ fakeOptions: { baseUrl: "https://host.example.test/freshrss" }, vars: { site: "https://host.example.test/freshrss/i/?a=normal" } });
		await assert.doesNotReject(rt.verify());
	});

	test("accepts the full API address", async () => {
		const { fake, rt } = setup();
		rt.setVariables({ site: `${fake.baseUrl}/api/greader.php` });
		await assert.doesNotReject(rt.verify());
	});

	test("a server that is not FreshRSS → 'No FreshRSS API found'", async () => {
		const { fake, rt } = setup();
		rt.setVariables({ site: `${fake.baseUrl}/wrong` });
		await assert.rejects(rt.verify(), /No FreshRSS API found/);
	});
});

describe("redirects (R20)", () => {
	test("a 301 to another host: verify asks for the final address and sends no POST", async () => {
		const { fake, rt } = setup({ vars: { site: "https://old.example.test" } });
		fake.redirects.push({ from: "https://old.example.test", to: fake.baseUrl, status: 301 });
		await assert.rejects(rt.verify(), (/** @type {unknown} */ err) => {
			assert.match(String(/** @type {Error} */ (err).message), /redirects to https:\/\/rss\.example\.test/);
			return true;
		});
		assert.equal(fake.requests.filter((r) => r.method === "POST").length, 0);
	});

	test("http → https: verify asks for the https address", async () => {
		const { fake, rt } = setup({ vars: { site: "http://rss.example.test" } });
		fake.redirects.push({ from: "http://rss.example.test", to: "https://rss.example.test", status: 301 });
		await assert.rejects(rt.verify(), /redirects to https:\/\/rss\.example\.test/);
		assert.equal(fake.requests.filter((r) => r.method === "POST").length, 0);
	});
});

describe("authentication failures (§10)", () => {
	test("wrong password: verify throws a friendly error (no condition); load also raises 'disable'", async () => {
		const { rt } = setup({ vars: { apiPassword: "wrong-password" } });
		await assert.rejects(rt.verify(), /rejected the username or API password/);
		assert.deepEqual(rt.conditions, []);
		await assert.rejects(rt.load(), /rejected the username or API password/);
		assert.equal(rt.conditions.length, 1);
		assert.equal(rt.conditions[0].type, "disable");
	});

	test("API password changed with a token cached: load raises 'disable' after one ClientLogin", async () => {
		const { fake, rt } = setup();
		await rt.load();
		fake.addUser("alice", "a-new-password");	// changed in FreshRSS; the cached token is now stale
		const from = fake.requests.length;
		await assert.rejects(rt.load(), (/** @type {any} */ e) => e.code === "credentials");
		assert.deepEqual(serverCalls(fake, from), ["GET /reader/api/0/subscription/list", "POST /accounts/ClientLogin"]);
		assert.equal(rt.conditions.length, 1);
		assert.equal(rt.conditions[0].type, "disable");
	});

	test("stale token (401): exactly one re-login and a retry", async () => {
		const { fake, rt } = setup();
		await rt.load();
		fake.rotateSalt();
		const from = fake.requests.length;
		await assert.doesNotReject(rt.load());
		const calls = serverCalls(fake, from);
		assert.equal(calls.filter((c) => c === "POST /accounts/ClientLogin").length, 1);
		assert.deepEqual(rt.conditions, []);
	});

	test("invalid user part in a cached token (400): one re-login and a retry", async () => {
		const { fake, rt, storage } = setup();
		await rt.load();
		storage.setItem("auth", "bad user!/0123456789abcdef0123456789abcdef01234567");
		const from = fake.requests.length;
		await assert.doesNotReject(rt.load());
		assert.equal(serverCalls(fake, from).filter((c) => c === "POST /accounts/ClientLogin").length, 1);
		assert.equal(storage.getItem("auth"), fake.authFor(USER));
	});

	test("a token cached for another user/server is not reused", async () => {
		const { fake, rt, storage } = setup();
		storage.setItem("auth", fake.authFor(USER));
		storage.setItem("authKey", "https://elsewhere.example.test\nbob");
		await rt.load();
		assert.equal(serverCalls(fake).filter((c) => c === "POST /accounts/ClientLogin").length, 1);
	});

	test("disabled account: login works but every call is 401 → 'password or disabled account' message", async () => {
		const { fake, rt } = setup();
		/** @type {any} */ (fake.users.get(USER)).enabled = false;
		await assert.rejects(rt.load(), /refused the API token[\s\S]*enabled/);
		assert.ok(rt.conditions.some((c) => c.type === "disable"));
		assert.ok(serverCalls(fake).includes("GET /check/compatibility"));
	});

	test("API disabled (503) → API-disabled message", async () => {
		const { fake, rt } = setup();
		fake.apiEnabled = false;
		await assert.rejects(rt.verify(), /API access is disabled/);
		await assert.rejects(rt.load(), /API access is disabled/);
	});

	test("a proxy that strips Authorization → specific message", async () => {
		const { fake, rt } = setup();
		fake.stripAuthHeader = true;
		await assert.rejects(rt.load(), /removing the Authorization header/);
	});

	test("the token is sent as 'GoogleLogin auth=…' and never logged", async () => {
		const { fake, rt } = setup({ runtime: { debug: false } });
		await rt.load();
		const authed = rt.requests.filter((r) => /\/reader\/api\/0\//.test(r.url));
		assert.ok(authed.length > 0);
		for (const r of authed) assert.equal(r.headers["Authorization"] ?? r.headers["authorization"], `GoogleLogin auth=${fake.authFor(USER)}`);
		assert.deepEqual(rt.secretLeaks, []);
	});
});
