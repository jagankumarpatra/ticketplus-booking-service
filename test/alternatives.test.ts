import { expect, it } from "vitest";
import { findNearbySeats } from "../src/alternatives.js";

it("suggests the closest contiguous seats without including held or booked seats", () => {
  const seats = ["A", "B"].flatMap((row) => [1, 2, 3, 4, 5].map((number) => ({ id: `${row}${number}`, row, number, status: row === "A" && number <= 2 ? "BOOKED" : "AVAILABLE" })));
  expect(findNearbySeats(seats, ["A1", "A2"]).map((seat) => seat.id)).toEqual(["A3", "A4"]);
  expect(findNearbySeats(seats, ["A1", "A3"])).toEqual([]);
  expect(findNearbySeats(seats, ["missing"])).toEqual([]);
});
