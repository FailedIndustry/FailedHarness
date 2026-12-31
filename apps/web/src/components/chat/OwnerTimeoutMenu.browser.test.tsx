import type { OrchestrationV2OwnerTimeout } from "@t3tools/contracts";
import { useState } from "react";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { OwnerTimeoutMenu } from "./OwnerTimeoutMenu";

function Harness() {
  const [value, setValue] = useState<OrchestrationV2OwnerTimeout | null>(null);
  return (
    <>
      <p role="status">{JSON.stringify(value)}</p>
      <OwnerTimeoutMenu value={value} disabled={false} onChange={setValue} />
    </>
  );
}

it("sets a rule and its wait time, names both on the trigger, and goes back to waiting", async () => {
  await using screen = await render(<Harness />, { router: false }); // no routes involved
  const rule = screen.getByRole("status");
  await userEvent.click(
    screen.getByRole("button", { name: "If you don't answer: Waits for your answer" }),
  );
  await expect
    .element(page.getByRole("menuitemradio", { name: "Keep waiting" }))
    .toHaveAttribute("aria-checked", "true");
  // Without a rule there is no wait time to choose.
  await expect.element(page.getByText("Wait time")).not.toBeInTheDocument();

  await userEvent.click(page.getByRole("menuitemradio", { name: "Continue without me" }));
  await expect.element(rule).toHaveTextContent('{"action":"continue","afterMinutes":15}');
  await userEvent.click(page.getByRole("menuitemradio", { name: "1 hour" }));
  await expect.element(rule).toHaveTextContent('{"action":"continue","afterMinutes":60}');
  await expect.element(screen.getByText("Continues without you after 1 hour")).toBeVisible();

  await userEvent.click(page.getByRole("menuitemradio", { name: "Stop the run" }));
  await expect.element(rule).toHaveTextContent('{"action":"stop","afterMinutes":60}');
  await userEvent.click(page.getByRole("menuitemradio", { name: "Keep waiting" }));
  await expect.element(rule).toHaveTextContent("null");
});
