import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { RichText } from "./RichText";

afterEach(cleanup);

const fade = { animation: "fadeIn", sep: "word", duration: 240 } as const;
const reply = (text: string) => (
  <RichText mode="streaming" isAnimating animated={fade}>
    {text}
  </RichText>
);

it("keeps the fade on words still arriving and drops it from words already shown", () => {
  const { container, rerender } = render(reply("First words here"));
  const fading = () => Array.from(container.querySelectorAll<HTMLElement>("[data-sd-animate]"), (word) => word.textContent?.trim());
  expect(fading()).toEqual(["First", "words", "here"]);
  rerender(reply("First words here and more"));
  expect(fading()).toEqual(["and", "more"]);
  expect(container.textContent).toBe("First words here and more");
});
