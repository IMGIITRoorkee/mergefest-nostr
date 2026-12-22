import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach } from "vitest";
import { resetClock } from "../src/lib/clock";

afterEach(() => {
  cleanup();
  localStorage.clear();
  resetClock();
});
