# Task 5: Batch Booking with a Fair Waiting List

This app lets parents join coaching courses and lets the office see members and waiting people. Course data comes from `data/batches.json`.

## Rules used

- A person joining a course with a free place and nobody waiting becomes a member.
- If the course is full, the person joins the end of the waiting list.
- One person is one phone number, compared using the last 10 digits.
- The database has a unique index so nobody can be active in the same course twice.
- Overlapping courses for the same person are refused with `time_clash`.
- When a member leaves, the person waiting longest becomes a member at once.
- Joins run inside a database transaction, so members never exceed the number of places.

## Parents page

Parents can see courses, free places, join a course, check their waiting position and leave.

![Parents page](docs/parents.png)

## Office page

The office can see all members and waiting people, with the time each person joined or started waiting.

![Office page](docs/office.png)

## Run the app

```powershell
npm start