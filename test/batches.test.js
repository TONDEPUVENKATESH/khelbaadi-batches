const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createApp } = require("../src/app");

const courses = [
  {
    id: "A", name: "Course A", venue: "Test", days: ["Mon"],
    starts: "17:00", ends: "18:00", places: 1, monthly_fee_inr: 1000
  },
  {
    id: "B", name: "Course B", venue: "Test", days: ["Mon"],
    starts: "17:30", ends: "18:30", places: 2, monthly_fee_inr: 1000
  },
  {
    id: "C", name: "Course C", venue: "Test", days: ["Mon"],
    starts: "18:00", ends: "19:00", places: 2, monthly_fee_inr: 1000
  }
];

function makeApp() {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "khelbaadi-batches-"));
  return createApp({ dbPath: path.join(folder, "test.db"), courses });
}

test("free place: first person becomes a member", () => {
  const app = makeApp();
  const result = app.join("A", "Aarav", "98765 43210");
  assert.equal(result.status, 201);
  assert.equal(result.body.result, "member");
  app.db.close();
});

test("full course: next people wait in order", () => {
  const app = makeApp();
  app.join("A", "Aarav", "9000000001");

  const second = app.join("A", "Bhavya", "9000000002");
  const third = app.join("A", "Charan", "9000000003");

  assert.equal(second.body.result, "waiting_1");
  assert.equal(third.body.result, "waiting_2");
  app.db.close();
});

test("same phone formats: nobody can join the same course twice", () => {
  const app = makeApp();
  app.join("A", "Aarav", "+91 98765 43210");

  const again = app.join("A", "Aarav", "098765-43210");
  assert.equal(again.status, 409);
  assert.equal(again.body.result, "already_in");
  app.db.close();
});

test("member leaves: longest waiting person becomes member", () => {
  const app = makeApp();
  app.join("A", "Aarav", "9000000001");
  app.join("A", "Bhavya", "9000000002");
  app.join("A", "Charan", "9000000003");

  const result = app.leave("A", "9000000001");
  assert.equal(result.body.result, "left");
  assert.equal(result.body.promoted.name, "Bhavya");
  assert.equal(app.statusFor("A", "9000000002").body.result, "member");
  assert.equal(app.statusFor("A", "9000000003").body.result, "waiting_1");
  app.db.close();
});

test("time clash: overlapping course is refused, exact end time is allowed", () => {
  const app = makeApp();
  app.join("A", "Aarav", "98765 43210");

  const clash = app.join("B", "Aarav", "98765 43210");
  assert.equal(clash.status, 409);
  assert.equal(clash.body.result, "time_clash");

  const allowed = app.join("C", "Aarav", "98765 43210");
  assert.equal(allowed.status, 201);
  assert.equal(allowed.body.result, "member");
  app.db.close();
});