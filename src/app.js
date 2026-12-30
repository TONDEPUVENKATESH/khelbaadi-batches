const http = require("http");
const fs = require("fs");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  }[ch]));
}

function normalizePhone(phone) {
  const digits = String(phone || "").replace(/\D/g, "");
  return digits.length >= 10 ? digits.slice(-10) : "";
}

function loadCourses() {
  const file = path.join(__dirname, "..", "data", "batches.json");
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function createApp(options = {}) {
  const dbPath = options.dbPath || path.join(__dirname, "..", "data", "batches.db");
  const courses = options.courses || loadCourses();
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });

  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS courses (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      venue TEXT NOT NULL,
      days TEXT NOT NULL,
      starts TEXT NOT NULL,
      ends TEXT NOT NULL,
      places INTEGER NOT NULL,
      monthly_fee_inr INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS people (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      phone10 TEXT NOT NULL UNIQUE
    );
    CREATE TABLE IF NOT EXISTS entries (
      id INTEGER PRIMARY KEY,
      course_id TEXT NOT NULL REFERENCES courses(id),
      person_id INTEGER NOT NULL REFERENCES people(id),
      status TEXT NOT NULL CHECK (status IN ('member', 'waiting', 'left')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS one_active_entry_per_course
      ON entries(course_id, person_id)
      WHERE status IN ('member', 'waiting');
  `);

  const saveCourse = db.prepare(`
    INSERT INTO courses (id, name, venue, days, starts, ends, places, monthly_fee_inr)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name, venue = excluded.venue, days = excluded.days,
      starts = excluded.starts, ends = excluded.ends, places = excluded.places,
      monthly_fee_inr = excluded.monthly_fee_inr
  `);
  for (const course of courses) {
    saveCourse.run(
      course.id, course.name, course.venue, course.days.join(","),
      course.starts, course.ends, course.places, course.monthly_fee_inr
    );
  }

  function courseRows() {
    return db.prepare(`
      SELECT c.*,
        SUM(CASE WHEN e.status = 'member' THEN 1 ELSE 0 END) AS members,
        SUM(CASE WHEN e.status = 'waiting' THEN 1 ELSE 0 END) AS waiting
      FROM courses c
      LEFT JOIN entries e ON e.course_id = c.id AND e.status IN ('member', 'waiting')
      GROUP BY c.id
      ORDER BY c.id
    `).all().map((course) => ({
      id: course.id,
      name: course.name,
      venue: course.venue,
      days: course.days.split(","),
      starts: course.starts,
      ends: course.ends,
      places: course.places,
      monthlyFeeInr: course.monthly_fee_inr,
      members: Number(course.members || 0),
      waiting: Number(course.waiting || 0),
      freePlaces: Math.max(0, course.places - Number(course.members || 0))
    }));
  }

  function waitingPosition(entry) {
    const row = db.prepare(`
      SELECT COUNT(*) AS position FROM entries
      WHERE course_id = ? AND status = 'waiting' AND id <= ?
    `).get(entry.course_id, entry.id);
    return Number(row.position);
  }

  function join(courseId, name, phone) {
    const phone10 = normalizePhone(phone);
    if (!String(name || "").trim() || phone10.length !== 10) {
      return { status: 400, body: { result: "invalid", error: "Name and a 10-digit phone number are required" } };
    }

    db.exec("BEGIN IMMEDIATE");
    try {
      const course = db.prepare("SELECT * FROM courses WHERE id = ?").get(courseId);
      if (!course) {
        db.exec("ROLLBACK");
        return { status: 404, body: { result: "course_not_found", error: "Course not found" } };
      }

      db.prepare(`
        INSERT INTO people (name, phone10) VALUES (?, ?)
        ON CONFLICT(phone10) DO UPDATE SET name = excluded.name
      `).run(String(name).trim(), phone10);
      const person = db.prepare("SELECT * FROM people WHERE phone10 = ?").get(phone10);

      const sameCourse = db.prepare(`
        SELECT * FROM entries
        WHERE course_id = ? AND person_id = ? AND status IN ('member', 'waiting')
      `).get(courseId, person.id);
      if (sameCourse) {
        db.exec("COMMIT");
        return { status: 409, body: { result: "already_in", error: "This person is already in this course" } };
      }

      const active = db.prepare(`
        SELECT c.* FROM entries e JOIN courses c ON c.id = e.course_id
        WHERE e.person_id = ? AND e.status IN ('member', 'waiting') AND e.course_id <> ?
      `).all(person.id, courseId);
      const courseDays = course.days.split(",");
      const clash = active.some((other) =>
        other.days.split(",").some((day) => courseDays.includes(day)) &&
        course.starts < other.ends && other.starts < course.ends
      );
      if (clash) {
        db.exec("COMMIT");
        return { status: 409, body: { result: "time_clash", error: "This course overlaps another course for this person" } };
      }

      const counts = db.prepare(`
        SELECT
          SUM(CASE WHEN status = 'member' THEN 1 ELSE 0 END) AS members,
          SUM(CASE WHEN status = 'waiting' THEN 1 ELSE 0 END) AS waiting
        FROM entries WHERE course_id = ? AND status IN ('member', 'waiting')
      `).get(courseId);
      const members = Number(counts.members || 0);
      const waiting = Number(counts.waiting || 0);
      const status = members < course.places && waiting === 0 ? "member" : "waiting";
      const now = new Date().toISOString();

      const inserted = db.prepare(`
        INSERT INTO entries (course_id, person_id, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?)
      `).run(courseId, person.id, status, now, now);
      const entry = db.prepare("SELECT * FROM entries WHERE id = ?").get(Number(inserted.lastInsertRowid));
      const position = status === "waiting" ? waitingPosition(entry) : null;
      db.exec("COMMIT");

      return {
        status: 201,
        body: {
          result: status === "member" ? "member" : `waiting_${position}`,
          entry: { courseId, name: person.name, phone10, status, position }
        }
      };
    } catch (error) {
      try { db.exec("ROLLBACK"); } catch {}
      if (String(error.message).includes("UNIQUE")) {
        return { status: 409, body: { result: "already_in", error: "This person is already in this course" } };
      }
      throw error;
    }
  }

  function leave(courseId, phone) {
    const phone10 = normalizePhone(phone);
    db.exec("BEGIN IMMEDIATE");
    try {
      const entry = db.prepare(`
        SELECT e.*, p.name, p.phone10 FROM entries e
        JOIN people p ON p.id = e.person_id
        WHERE e.course_id = ? AND p.phone10 = ? AND e.status IN ('member', 'waiting')
      `).get(courseId, phone10);
      if (!entry) {
        db.exec("COMMIT");
        return { status: 404, body: { result: "not_in", error: "This person is not in this course" } };
      }

      const now = new Date().toISOString();
      db.prepare("UPDATE entries SET status = 'left', updated_at = ? WHERE id = ?").run(now, entry.id);

      let promoted = null;
      if (entry.status === "member") {
        const next = db.prepare(`
          SELECT e.*, p.name, p.phone10 FROM entries e
          JOIN people p ON p.id = e.person_id
          WHERE e.course_id = ? AND e.status = 'waiting'
          ORDER BY e.created_at, e.id LIMIT 1
        `).get(courseId);
        if (next) {
          db.prepare("UPDATE entries SET status = 'member', updated_at = ? WHERE id = ?").run(now, next.id);
          promoted = { name: next.name, phone10: next.phone10, status: "member" };
        }
      }
      db.exec("COMMIT");
      return { status: 200, body: { result: "left", promoted } };
    } catch (error) {
      try { db.exec("ROLLBACK"); } catch {}
      throw error;
    }
  }

  function statusFor(courseId, phone) {
    const phone10 = normalizePhone(phone);
    const entry = db.prepare(`
      SELECT e.*, p.name, p.phone10 FROM entries e
      JOIN people p ON p.id = e.person_id
      WHERE e.course_id = ? AND p.phone10 = ? AND e.status IN ('member', 'waiting')
    `).get(courseId, phone10);
    if (!entry) return { status: 404, body: { result: "not_in", error: "This person is not in this course" } };
    const position = entry.status === "waiting" ? waitingPosition(entry) : null;
    return {
      status: 200,
      body: {
        result: entry.status === "member" ? "member" : `waiting_${position}`,
        entry: { courseId, name: entry.name, phone10, status: entry.status, position, since: entry.created_at }
      }
    };
  }

  function officeRows() {
    return db.prepare(`
      SELECT c.id AS course_id, c.name AS course_name, p.name, p.phone10,
        e.status, e.created_at
      FROM entries e
      JOIN courses c ON c.id = e.course_id
      JOIN people p ON p.id = e.person_id
      WHERE e.status IN ('member', 'waiting')
      ORDER BY c.id, CASE e.status WHEN 'member' THEN 0 ELSE 1 END, e.created_at, e.id
    `).all();
  }

  function sendJson(res, status, data) {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(data));
  }
  function sendHtml(res, html) {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(html);
  }
  function readJson(req) {
    return new Promise((resolve, reject) => {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        try { resolve(JSON.parse(body || "{}")); } catch { resolve({}); }
      });
      req.on("error", reject);
    });
  }

  function page(title, content) {
    return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${escapeHtml(title)}</title>
<style>
  *{box-sizing:border-box} body{margin:0;font-family:Arial,sans-serif;background:#f6f1e7;color:#21312a}
    main{max-width:1080px;margin:32px auto;padding:28px}
  h1{margin:0 0 8px}.sub{color:#68766f;margin-bottom:24px}
  .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:16px}
  .card,.panel{background:#fffdf8;border:1px solid #e4d9c6;border-radius:18px;padding:20px;
    box-shadow:0 14px 35px rgba(60,48,25,.10)}
  .panel{margin-top:22px}.free{font-size:28px;font-weight:bold;color:#176b4d}
  label{display:block;font-weight:bold;margin:12px 0 6px}
  input,select{width:100%;min-height:46px;padding:10px 12px;border:1px solid #cfc3ad;
    border-radius:10px;background:#fff;color:#21312a;font-size:16px}
  button{min-height:46px;padding:11px 20px;margin-top:16px;border:0;border-radius:10px;
    background:#176b4d;color:#fff;font-size:16px;font-weight:bold;cursor:pointer}
  button.leave{background:#8a3b2e;padding:8px 13px;margin:0;min-height:38px}
  table{width:100%;border-collapse:collapse;background:#fffdf8}
  th,td{padding:12px;border-bottom:1px solid #e4d9c6;text-align:left}
  .message{font-weight:bold;margin-top:14px}.small{color:#68766f}
  a{color:#176b4d;font-weight:bold}
</style></head><body><main>${content}</main></body></html>`;
  }

  function courseOptions() {
    return courseRows().map((course) =>
      `<option value="${course.id}">${escapeHtml(course.id)} - ${escapeHtml(course.name)} (${escapeHtml(course.venue)})</option>`
    ).join("");
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    try {
      if (req.method === "GET" && url.pathname === "/") {
        const cards = courseRows().map((course) => `
          <section class="card">
            <h2>${escapeHtml(course.name)}</h2>
            <p>${escapeHtml(course.venue)}<br>
            ${escapeHtml(course.days.join(", "))} · ${course.starts}-${course.ends}<br>
            ₹${course.monthlyFeeInr.toLocaleString("en-IN")} per month</p>
            <div class="free">${course.freePlaces} free places</div>
            <p class="small">${course.members} members · ${course.waiting} waiting · ${course.places} places</p>
          </section>`).join("");

        sendHtml(res, page("Batch Booking", `
          <h1>Batch Booking</h1>
          <p class="sub">Join a course or check your place in the waiting list.</p>
          <div class="grid">${cards}</div>

          <section class="panel">
            <h2>Join a course</h2>
            <label for="joinCourse">Course</label>
            <select id="joinCourse">${courseOptions()}</select>
            <label for="joinName">Name</label>
            <input id="joinName" type="text" autocomplete="name" placeholder="Student name">
            <label for="joinPhone">Phone</label>
            <input id="joinPhone" type="text" inputmode="tel" autocomplete="tel" placeholder="98765 43210">
            <button id="joinButton" type="button">Join</button>
            <p id="joinMessage" class="message"></p>
          </section>

          <section class="panel">
            <h2>Check my place or leave</h2>
            <label for="checkCourse">Course</label>
            <select id="checkCourse">${courseOptions()}</select>
            <label for="checkPhone">Phone</label>
            <input id="checkPhone" type="text" inputmode="tel" placeholder="98765 43210">
            <button id="checkButton" type="button">Check my place</button>
            <button id="leaveButton" type="button">Leave course</button>
            <p id="checkMessage" class="message"></p>
          </section>
          <p><a href="/office">Office page</a></p>
          <script>
            async function postJson(path, data) {
              const response = await fetch(path, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(data)
              });
              return { ok: response.ok, data: await response.json() };
            }
            document.getElementById("joinButton").addEventListener("click", async () => {
              const result = await postJson("/api/join", {
                courseId: document.getElementById("joinCourse").value,
                name: document.getElementById("joinName").value,
                phone: document.getElementById("joinPhone").value
              });
              document.getElementById("joinMessage").textContent =
                result.ok ? "Result: " + result.data.result : result.data.error;
              if (result.ok) setTimeout(() => location.reload(), 1200);
            });
            document.getElementById("checkButton").addEventListener("click", async () => {
              const courseId = document.getElementById("checkCourse").value;
              const phone = document.getElementById("checkPhone").value;
              const response = await fetch("/api/status?courseId=" + encodeURIComponent(courseId) +
                "&phone=" + encodeURIComponent(phone));
              const data = await response.json();
              document.getElementById("checkMessage").textContent =
                response.ok ? "Result: " + data.result : data.error;
            });
            document.getElementById("leaveButton").addEventListener("click", async () => {
              const result = await postJson("/api/leave", {
                courseId: document.getElementById("checkCourse").value,
                phone: document.getElementById("checkPhone").value
              });
              document.getElementById("checkMessage").textContent =
                result.ok ? "Result: left" : result.data.error;
              if (result.ok) setTimeout(() => location.reload(), 1200);
            });
          </script>
        `));
        return;
      }

      if (req.method === "GET" && url.pathname === "/office") {
        const rows = officeRows().map((row) => `
          <tr>
            <td>${escapeHtml(row.course_id)} - ${escapeHtml(row.course_name)}</td>
            <td>${escapeHtml(row.name)}</td>
            <td>${escapeHtml(row.phone10)}</td>
            <td>${escapeHtml(row.status)}</td>
            <td>${escapeHtml(new Date(row.created_at).toLocaleString("en-IN"))}</td>
            <td><button class="leave" data-course="${escapeHtml(row.course_id)}"
              data-phone="${escapeHtml(row.phone10)}">Leave</button></td>
          </tr>`).join("");
        sendHtml(res, page("Office - Batch Booking", `
          <h1>Office</h1>
          <p class="sub">All members and waiting people, with waiting since time.</p>
          <table>
            <thead><tr><th>Course</th><th>Name</th><th>Phone</th><th>Status</th><th>Since</th><th></th></tr></thead>
            <tbody>${rows || '<tr><td colspan="6">No entries yet</td></tr>'}</tbody>
          </table>
          <p><a href="/">Parents page</a></p>
          <script>
            document.querySelectorAll("button.leave").forEach((button) => {
              button.addEventListener("click", async () => {
                await fetch("/api/leave", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({ courseId: button.dataset.course, phone: button.dataset.phone })
                });
                location.reload();
              });
            });
          </script>
        `));
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/courses") {
        sendJson(res, 200, { courses: courseRows() });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/join") {
        const data = await readJson(req);
        const result = join(data.courseId, data.name, data.phone);
        sendJson(res, result.status, result.body);
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/leave") {
        const data = await readJson(req);
        const result = leave(data.courseId, data.phone);
        sendJson(res, result.status, result.body);
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/status") {
        const result = statusFor(url.searchParams.get("courseId"), url.searchParams.get("phone"));
        sendJson(res, result.status, result.body);
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/office") {
        sendJson(res, 200, { entries: officeRows() });
        return;
      }
      sendJson(res, 404, { error: "Not found" });
    } catch (error) {
      sendJson(res, 500, { error: "Something went wrong" });
    }
  });

  return { server, db, join, leave, statusFor, courseRows };
}

module.exports = { createApp, normalizePhone };