const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createApp } = require("../src/app");

async function main() {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "khelbaadi-concurrent-"));
  const app = createApp({
    dbPath: path.join(folder, "concurrent.db"),
    courses: [{
      id: "LAST",
      name: "Last place test",
      venue: "Test",
      days: ["Mon"],
      starts: "17:00",
      ends: "18:00",
      places: 20,
      monthly_fee_inr: 1000
    }]
  });

  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;

  async function join(number) {
    const response = await fetch(`${baseUrl}/api/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        courseId: "LAST",
        name: `Person ${number}`,
        phone: String(9100000000 + number)
      })
    });
    return response.json();
  }

  try {
    // Fill 19 of 20 places, leaving exactly one free place.
    for (let number = 1; number <= 19; number++) {
      const result = await join(number);
      assert.equal(result.result, "member");
    }

    // Send 20 joins for the last place at the same time.
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, index) => join(20 + index))
    );
    const newMembers = results.filter((result) => result.result === "member").length;
    const waiting = results.filter((result) => result.result.startsWith("waiting_")).length;

    const course = app.courseRows().find((item) => item.id === "LAST");
    assert.equal(newMembers, 1);
    assert.equal(waiting, 19);
    assert.equal(course.members, 20);
    assert.equal(course.waiting, 19);
    assert.ok(course.members <= course.places);

    console.log("20 joins sent for the last place at the same time");
    console.log(`New members: ${newMembers}`);
    console.log(`Waiting: ${waiting}`);
    console.log(`Total members: ${course.members}/${course.places}`);
    console.log("PASS: members never exceeded places");
  } finally {
    await new Promise((resolve) => app.server.close(resolve));
    app.db.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});