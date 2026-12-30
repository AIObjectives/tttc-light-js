import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { createErrorResponse, ERROR_CODES } from "tttc-common/errors";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Feedback from "../Feedback";

const { toast, fetchWithRequestId } = vi.hoisted(() => ({
  toast: { success: vi.fn(), error: vi.fn() },
  fetchWithRequestId: vi.fn(),
}));

vi.mock("sonner", () => ({ toast }));
vi.mock("@/lib/api/fetchWithRequestId", () => ({ fetchWithRequestId }));
vi.mock("@/lib/firebase/getIdToken", () => ({
  fetchToken: vi.fn().mockResolvedValue({ tag: "success", value: "token" }),
}));
vi.mock("@/lib/query/useUserQuery", () => ({
  useUserQuery: () => ({
    user: { uid: "user-1" },
    loading: false,
    error: null,
    emailVerified: true,
  }),
}));

async function submitFeedback() {
  render(<Feedback />);
  fireEvent.click(screen.getByRole("button", { name: "Send feedback" }));
  fireEvent.change(await screen.findByPlaceholderText(/type your message/i), {
    target: { value: "hello" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Submit" }));
}

describe("Feedback", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(cleanup);

  it("thanks the user when the server accepts the feedback", async () => {
    fetchWithRequestId.mockResolvedValue(
      Response.json({
        success: true,
        message: "Feedback submitted successfully",
      }),
    );

    await submitFeedback();

    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith("Thank you for your feedback"),
    );
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("shows the server's error message when the feedback is rejected", async () => {
    const body = createErrorResponse(ERROR_CODES.AUTH_TOKEN_EXPIRED);
    fetchWithRequestId.mockResolvedValue(Response.json(body, { status: 401 }));

    await submitFeedback();

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(body.error.message),
    );
    expect(toast.success).not.toHaveBeenCalled();
  });
});
