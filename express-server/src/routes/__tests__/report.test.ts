import type { Response } from "express";
import type { ReportRef } from "tttc-common/firebase";
import { createMinimalTestEnv } from "tttc-common/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Firebase from "../../Firebase";
import { Bucket } from "../../storage";
import type { RequestWithOptionalAuth } from "../../types/request";
import { getUnifiedReportHandler, migrateReportUrlHandler } from "../report";
import { sendErrorByCode } from "../sendError";

const testReportId = "A1B2C3D4E5F6G7H8I9J0";

// Test constants to avoid magic strings
const TEST_CONSTANTS = {
  USER_ID: "test-user",
  BUCKET_NAME: "test-bucket",
  FILE_NAME: "test-file.json",
  LEGACY_FILE: "legacy-file.json",
  SIGNED_URL: "https://signed-url.com",
  LEGACY_SIGNED_URL: "https://legacy-signed-url.com",
  JOB_ID: "test-job-id",
  FIXED_DATE: new Date("2023-01-01T00:00:00Z"), // Fixed date for deterministic tests
} as const;

// Type definitions for mocks
interface MockLogger {
  info: ReturnType<typeof vi.fn>;
  warn: ReturnType<typeof vi.fn>;
  error: ReturnType<typeof vi.fn>;
  debug: ReturnType<typeof vi.fn>;
  child: ReturnType<typeof vi.fn>;
}

interface MockStorage {
  getUrl: ReturnType<typeof vi.fn>;
  // Add other Bucket methods as needed for testing
  name?: string;
  storage?: unknown;
  bucket?: unknown;
  decodeCredentials?: ReturnType<typeof vi.fn>;
  parseUri?: ReturnType<typeof vi.fn>;
  upload?: ReturnType<typeof vi.fn>;
  delete?: ReturnType<typeof vi.fn>;
}

// Mock response type that implements only the methods used in our handlers
interface MockResponse {
  status: ReturnType<typeof vi.fn>;
  json: ReturnType<typeof vi.fn>;
  send: ReturnType<typeof vi.fn>;
  set: ReturnType<typeof vi.fn>;
  end: ReturnType<typeof vi.fn>;
}

// Helper to cast mock response as Express Response for testing
// This approach is cleaner than trying to implement all Express Response properties
const asExpressResponse = (mockRes: MockResponse): Response =>
  mockRes as unknown as Response;

// Mock the server pipeline queue import
vi.mock("../../server", () => ({
  nodeWorkerQueue: {
    enqueue: vi.fn(),
  },
}));

// Create a focused mock request factory for testing
const createMockRequest = (
  params: Record<string, string> = {},
): RequestWithOptionalAuth => {
  const mockLogger: MockLogger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    child: vi.fn(),
  };
  mockLogger.child.mockReturnValue(mockLogger);

  const mockRequest = {
    params,
    query: {},
    body: {},
    headers: {},
    cookies: {},
    signedCookies: {},
    url: "/test",
    path: "/test",
    method: "GET",
    protocol: "http",
    secure: false,
    ip: "127.0.0.1",
    ips: [],
    subdomains: [],
    xhr: false,
    hostname: "localhost",
    fresh: false,
    stale: true,
    originalUrl: "/test",
    baseUrl: "",
    route: {},
    log: mockLogger,
    context: {
      env: createMinimalTestEnv(),
    },
    auth: undefined,
  } as unknown as RequestWithOptionalAuth;

  return mockRequest;
};

const createMockResponse = (): MockResponse => {
  const mockRes: MockResponse = {
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
    send: vi.fn().mockReturnThis(),
    set: vi.fn().mockReturnThis(),
    end: vi.fn().mockReturnThis(),
  };
  return mockRes;
};

// Mock Firebase functions
vi.mock("../../Firebase", async () => {
  return {
    findReportRefByUri: vi.fn(),
    getReportRefById: vi.fn(),
    getReportVersion: vi.fn(),
  };
});

// Mock Bucket class
vi.mock("../../storage", () => ({
  Bucket: vi.fn(),
}));

// Mock tttc-common/utils for validation functions
vi.mock("tttc-common/utils", () => ({
  FIRESTORE_ID_REGEX: /^[A-Za-z0-9]{20}$/,
}));

// Mock sendError functions
vi.mock("../sendError", () => ({
  sendErrorByCode: vi.fn(),
}));

// Test data factories to reduce duplication
const createTestReportRef = (
  overrides: Partial<ReportRef> = {},
): ReportRef => ({
  id: testReportId,
  userId: TEST_CONSTANTS.USER_ID,
  reportDataUri: `https://storage.googleapis.com/${TEST_CONSTANTS.BUCKET_NAME}/${TEST_CONSTANTS.FILE_NAME}`,
  title: "Test Report",
  description: "Test Description",
  numTopics: 5,
  numSubtopics: 10,
  numClaims: 20,
  numPeople: 3,
  createdDate: TEST_CONSTANTS.FIXED_DATE,
  jobId: TEST_CONSTANTS.JOB_ID,
  // Include new status fields for consistent behavior
  status: "completed",
  lastStatusUpdate: TEST_CONSTANTS.FIXED_DATE,
  processingSubState: null,
  ...overrides,
});

const publicMetadata = (ref: ReportRef) => {
  const { userId, jobId, reportDataUri, ...rest } = ref;
  return rest;
};

const createMockStorage = (
  urlValue: string = TEST_CONSTANTS.SIGNED_URL,
  shouldFail = false,
): MockStorage => ({
  getUrl: vi
    .fn()
    .mockResolvedValue(
      shouldFail
        ? { tag: "failure", error: new Error("Storage service unavailable") }
        : { tag: "success", value: urlValue },
    ),
});

const setupStorageMock = (storage: MockStorage) => {
  // biome-ignore lint/complexity/useArrowFunction: vitest 4 requires a real function/class here since this mock is invoked with `new`
  vi.mocked(Bucket).mockImplementation(function () {
    return storage as unknown as InstanceType<typeof Bucket>;
  });
};

const setupRequestParams = (
  params: Record<string, string>,
  req: RequestWithOptionalAuth,
) => {
  req.params = { ...req.params, ...params };
};

describe("Report Routes", () => {
  let mockReq: RequestWithOptionalAuth;
  let mockRes: ReturnType<typeof createMockResponse>;

  beforeEach(() => {
    mockReq = createMockRequest();
    mockRes = createMockResponse();
    vi.clearAllMocks();

    // Setup sendErrorByCode mock to behave like the real function
    vi.mocked(sendErrorByCode).mockImplementation((res, code) => {
      const statusCodes: Record<string, number> = {
        REPORT_NOT_FOUND: 404,
        INVALID_REPORT_URI: 400,
        STORAGE_ERROR: 500,
        SERVICE_UNAVAILABLE: 503,
        INTERNAL_ERROR: 500,
      };
      const messages: Record<string, string> = {
        REPORT_NOT_FOUND:
          "We couldn't find that report. It may have been deleted or moved.",
        INVALID_REPORT_URI: "The report address is invalid.",
        STORAGE_ERROR: "Unable to access the report. Please try again.",
        SERVICE_UNAVAILABLE:
          "Our service is temporarily unavailable. Please try again in a few minutes.",
        INTERNAL_ERROR: "Something went wrong on our end. Please try again.",
      };
      res.status(statusCodes[code] || 500).json({
        error: {
          message: messages[code] || "Unknown error",
          code,
        },
      });
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("getUnifiedReportHandler", () => {
    it("should handle Firebase ID and return finished report", async () => {
      const testReportRef = createTestReportRef({ status: "completed" });
      const mockStorage = createMockStorage();

      setupRequestParams({ identifier: testReportId }, mockReq);
      vi.mocked(Firebase.getReportRefById).mockResolvedValue(testReportRef);

      setupStorageMock(mockStorage);

      await getUnifiedReportHandler(mockReq, asExpressResponse(mockRes));

      expect(mockRes.json).toHaveBeenCalledWith({
        status: "finished",
        dataUrl: TEST_CONSTANTS.SIGNED_URL,
        metadata: publicMetadata(testReportRef),
        isOwner: false,
      });
    });

    it("returns full metadata to the owner", async () => {
      const testReportRef = createTestReportRef({ status: "completed" });
      setupRequestParams({ identifier: testReportId }, mockReq);
      mockReq.auth = {
        uid: TEST_CONSTANTS.USER_ID,
      } as RequestWithOptionalAuth["auth"];
      vi.mocked(Firebase.getReportRefById).mockResolvedValue(testReportRef);
      setupStorageMock(createMockStorage());

      await getUnifiedReportHandler(mockReq, asExpressResponse(mockRes));

      expect(mockRes.json).toHaveBeenCalledWith(
        expect.objectContaining({ metadata: testReportRef, isOwner: true }),
      );
    });

    it("should handle legacy bucket URL", async () => {
      const legacyIdentifier = `${TEST_CONSTANTS.BUCKET_NAME}/${TEST_CONSTANTS.LEGACY_FILE}`;
      const mockStorage = createMockStorage(TEST_CONSTANTS.LEGACY_SIGNED_URL);

      mockReq.params = {
        identifier: legacyIdentifier,
        reportUri: legacyIdentifier,
      };

      setupStorageMock(mockStorage);
      vi.mocked(Firebase.findReportRefByUri).mockResolvedValue({
        id: testReportId,
        data: createTestReportRef(),
      });

      await getUnifiedReportHandler(mockReq, asExpressResponse(mockRes));

      expect(mockRes.json).toHaveBeenCalledWith({
        status: "finished",
        dataUrl: TEST_CONSTANTS.LEGACY_SIGNED_URL,
      });
    });

    describe("legacy URL access control", () => {
      const legacyUri = `${TEST_CONSTANTS.BUCKET_NAME}/${TEST_CONSTANTS.FILE_NAME}`;
      const privateRef = {
        id: testReportId,
        data: createTestReportRef({ isPublic: false }),
      };

      const requestLegacy = async (identifier: string, uid?: string) => {
        const storage = createMockStorage();
        setupStorageMock(storage);
        mockReq.params = { identifier };
        if (uid) mockReq.auth = { uid } as RequestWithOptionalAuth["auth"];
        await getUnifiedReportHandler(mockReq, asExpressResponse(mockRes));
        return storage;
      };

      it.each([
        ["anonymous users", undefined],
        ["other users", "someone-else"],
      ])("does not sign a private report for %s", async (_label, uid) => {
        vi.mocked(Firebase.findReportRefByUri).mockResolvedValue(privateRef);
        const storage = await requestLegacy(legacyUri, uid);
        expect(storage.getUrl).not.toHaveBeenCalled();
        expect(mockRes.status).toHaveBeenCalledWith(404);
      });

      it("signs a private report for its owner", async () => {
        vi.mocked(Firebase.findReportRefByUri).mockResolvedValue(privateRef);
        const storage = await requestLegacy(legacyUri, TEST_CONSTANTS.USER_ID);
        expect(storage.getUrl).toHaveBeenCalledWith(TEST_CONSTANTS.FILE_NAME);
      });

      it("does not sign an object that has no report record", async () => {
        vi.mocked(Firebase.findReportRefByUri).mockResolvedValue(null);
        const storage = await requestLegacy(legacyUri);
        expect(storage.getUrl).not.toHaveBeenCalled();
        expect(mockRes.status).toHaveBeenCalledWith(404);
      });

      it("rejects buckets outside the allowlist without a lookup", async () => {
        const storage = await requestLegacy("some-other-bucket/file.json");
        expect(Firebase.findReportRefByUri).not.toHaveBeenCalled();
        expect(storage.getUrl).not.toHaveBeenCalled();
        expect(mockRes.status).toHaveBeenCalledWith(404);
      });
    });

    it("should handle processing report", async () => {
      const testReportRef = createTestReportRef({
        reportDataUri: "", // Processing report has no URI yet
        numTopics: 0,
        numSubtopics: 0,
        numClaims: 0,
        numPeople: 0,
        status: "processing",
        processingSubState: "clustering",
      });

      mockReq.params = { identifier: testReportId };
      vi.mocked(Firebase.getReportRefById).mockResolvedValue(testReportRef);

      await getUnifiedReportHandler(mockReq, asExpressResponse(mockRes));

      expect(mockRes.json).toHaveBeenCalledWith({
        status: "clustering",
        metadata: publicMetadata(testReportRef),
        isOwner: false,
      });
    });

    it("should handle report not found", async () => {
      mockReq.params = { identifier: testReportId };
      vi.mocked(Firebase.getReportRefById).mockResolvedValue(null);

      await getUnifiedReportHandler(mockReq, asExpressResponse(mockRes));

      expect(mockRes.json).toHaveBeenCalledWith({
        error: {
          code: "REPORT_NOT_FOUND",
          message:
            "We couldn't find that report. It may have been deleted or moved.",
        },
      });
    });

    it("should handle storage errors gracefully", async () => {
      const testReportRef = createTestReportRef({ status: "completed" });
      const mockStorage = createMockStorage("", true); // shouldFail = true

      mockReq.params = { identifier: testReportId };
      vi.mocked(Firebase.getReportRefById).mockResolvedValue(testReportRef);

      setupStorageMock(mockStorage);

      await getUnifiedReportHandler(mockReq, asExpressResponse(mockRes));

      expect(mockRes.json).toHaveBeenCalledWith({
        error: {
          code: "STORAGE_ERROR",
          message: "Unable to access the report. Please try again.",
        },
      });
    });

    it("should validate Firebase ID format", async () => {
      // Test invalid Firebase ID (too short)
      mockReq.params = { identifier: "invalid-id" };

      await getUnifiedReportHandler(mockReq, asExpressResponse(mockRes));

      // Should be treated as legacy URL and fail parsing
      expect(mockRes.json).toHaveBeenCalledWith({
        error: {
          code: "REPORT_NOT_FOUND",
          message:
            "We couldn't find that report. It may have been deleted or moved.",
        },
      });
    });

    it("should handle malicious input safely", async () => {
      // Test path traversal attempt
      const maliciousId = "../../../etc/passwd";
      mockReq.params = { identifier: maliciousId };

      await getUnifiedReportHandler(mockReq, asExpressResponse(mockRes));

      // Should fail safely - malicious input is treated as legacy URL and fails parsing
      // This is acceptable as it doesn't expose system paths and fails securely
      expect(mockRes.json).toHaveBeenCalledWith({
        error: {
          code: "REPORT_NOT_FOUND",
          message:
            "We couldn't find that report. It may have been deleted or moved.",
        },
      });

      // Ensure Firebase functions are not called with malicious input
      expect(Firebase.getReportRefById).not.toHaveBeenCalled();
    });

    it("should handle XSS attempts in identifiers", async () => {
      const xssAttempt = '<script>alert("xss")</script>';
      mockReq.params = { identifier: xssAttempt };

      await getUnifiedReportHandler(mockReq, asExpressResponse(mockRes));

      // XSS attempt is treated as legacy URL and fails safely
      expect(mockRes.json).toHaveBeenCalledWith({
        error: {
          code: "REPORT_NOT_FOUND",
          message:
            "We couldn't find that report. It may have been deleted or moved.",
        },
      });
    });
  });

  describe("Integration Tests", () => {
    it("should handle the transition from Firebase ID to legacy URL fallback", async () => {
      const invalidFirebaseId = "invalid-format";
      const mockStorage = createMockStorage();

      mockReq.params = { identifier: invalidFirebaseId };

      // Mock Firebase to return null (not found) for invalid format
      // This will cause it to fallback to legacy handling
      setupStorageMock(mockStorage);

      await getUnifiedReportHandler(mockReq, asExpressResponse(mockRes));

      expect(mockRes.json).toHaveBeenCalledWith({
        error: {
          code: "REPORT_NOT_FOUND",
          message:
            "We couldn't find that report. It may have been deleted or moved.",
        },
      });
    });

    it("should handle route parameter mismatch gracefully", async () => {
      // Test that getBucketAndFileName works with both parameter names
      const testUri = `${TEST_CONSTANTS.BUCKET_NAME}/${TEST_CONSTANTS.FILE_NAME}`;

      // Test with reportUri parameter (migration route)
      mockReq.params = { reportUri: testUri };
      await migrateReportUrlHandler(mockReq, asExpressResponse(mockRes));

      expect(Firebase.findReportRefByUri).toHaveBeenCalled();

      // Reset mocks
      vi.clearAllMocks();
      mockRes = createMockResponse();

      // Test with identifier parameter (unified route)
      mockReq.params = { identifier: testUri };
      const mockStorage = createMockStorage();
      setupStorageMock(mockStorage);
      vi.mocked(Firebase.findReportRefByUri).mockResolvedValue({
        id: testReportId,
        data: createTestReportRef(),
      });

      await getUnifiedReportHandler(mockReq, asExpressResponse(mockRes));

      expect(mockRes.json).toHaveBeenCalledWith({
        status: "finished",
        dataUrl: TEST_CONSTANTS.SIGNED_URL,
      });
    });

    it("should maintain consistent error handling across all endpoints", async () => {
      const testId = testReportId;

      // Test unified handler error
      mockReq.params = { identifier: testId };
      vi.mocked(Firebase.getReportRefById).mockRejectedValue(
        new Error("DB Error"),
      );

      await getUnifiedReportHandler(mockReq, asExpressResponse(mockRes));

      expect(mockRes.json).toHaveBeenCalledWith({
        error: {
          code: "SERVICE_UNAVAILABLE",
          message:
            "Our service is temporarily unavailable. Please try again in a few minutes.",
        },
      });

      // Reset and test migration handler error
      vi.clearAllMocks();
      mockRes = createMockResponse();

      const testUri = `${TEST_CONSTANTS.BUCKET_NAME}/${TEST_CONSTANTS.FILE_NAME}`;
      mockReq.params = { reportUri: testUri };
      vi.mocked(Firebase.findReportRefByUri).mockRejectedValue(
        new Error("DB Error"),
      );

      await migrateReportUrlHandler(mockReq, asExpressResponse(mockRes));

      expect(mockRes.json).toHaveBeenCalledWith({
        error: {
          code: "SERVICE_UNAVAILABLE",
          message:
            "Our service is temporarily unavailable. Please try again in a few minutes.",
        },
      });
    });
  });
});
