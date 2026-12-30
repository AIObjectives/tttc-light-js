import type { Response } from "express";
import * as api from "tttc-common/api";
import { ERROR_CODES } from "tttc-common/errors";
import type { ElicitationEventSummary } from "tttc-common/firebase";
import { logger } from "tttc-common/logger";
import { CAPABILITIES, isEventOrganizer } from "tttc-common/permissions";
import * as prompts from "tttc-common/prompts";
import type * as schema from "tttc-common/schema";
import { admin, db, getCollectionName } from "../Firebase";
import { isFeatureEnabled } from "../featureFlags";
import { FEATURE_FLAGS } from "../featureFlags/constants";
import { nodeWorkerQueue } from "../server";
import { createStorage } from "../storage";
import type { RequestWithAuth } from "../types/request";
import {
  addAnonymousNames,
  buildPipelineJob,
  calculateDataSize,
  createAndSaveReport,
  createUserDocuments,
} from "./create";
import { sendErrorByCode } from "./sendError";

const MAX_EVENT_REPORT_BYTES = CAPABILITIES.large_uploads.csvSizeLimit;

const elicitationLogger = logger.child({ module: "elicitation" });

/**
 * Sanitize a CSV cell value to prevent formula injection in spreadsheet apps.
 * Prefixes cells starting with formula characters with a single quote.
 */
function sanitizeCsvCell(value: string): string {
  const str = String(value ?? "");
  if (/^\s*[=+\-@]/.test(str) || /^[\t\r]/.test(str)) {
    return `'${str}`;
  }
  return str;
}

/**
 * Escape and optionally quote a CSV cell value per RFC 4180.
 */
function escapeCsvValue(value: string): string {
  const sanitized = sanitizeCsvCell(value);
  if (
    sanitized.includes(",") ||
    sanitized.includes('"') ||
    sanitized.includes("\n") ||
    sanitized.includes("\r")
  ) {
    return `"${sanitized.replace(/"/g, '""')}"`;
  }
  return sanitized;
}

/**
 * Serialize a Firestore field value to a plain string for CSV output.
 * Handles Timestamps, arrays, and nested objects gracefully.
 */
function serializeFieldValue(value: unknown): string {
  if (value === null || value === undefined) return "";
  // Firestore Timestamp: has a toDate() method
  if (
    typeof value === "object" &&
    "toDate" in value &&
    typeof (value as { toDate: unknown }).toDate === "function"
  ) {
    return (value as { toDate: () => Date }).toDate().toISOString();
  }
  if (Array.isArray(value)) {
    return value.map((item) => serializeFieldValue(item)).join("; ");
  }
  if (typeof value === "object") {
    return JSON.stringify(value);
  }
  return String(value);
}

const PARTICIPANT_EXCLUDED_FIELDS = new Set([
  "interactions",
  "name",
  "limit_reached_notified",
  "event_id",
]);

/**
 * Returns true for participant interaction objects that are user messages
 * (bot responses carry a 'response' field; user messages do not).
 */
function isUserMessage(i: unknown): i is { message: unknown } {
  return (
    typeof i === "object" && i !== null && "message" in i && !("response" in i)
  );
}

/**
 * Convert a participant Firestore document into a flat string record for CSV output.
 */
function participantDocToRow(
  data: FirebaseFirestore.DocumentData,
): Record<string, string> {
  const commentBody = (
    Array.isArray(data.interactions) ? data.interactions : []
  )
    .filter(isUserMessage)
    .map((i) => String(i.message ?? ""))
    .join(" ")
    .replace(/\[/g, "")
    .replace(/\]/g, "")
    .replace(/'/g, "");

  const dynamicFields = Object.fromEntries(
    Object.entries(data)
      .filter(
        ([key, value]) =>
          !PARTICIPANT_EXCLUDED_FIELDS.has(key) && value != null,
      )
      .map(([key, value]) => [key, serializeFieldValue(value)]),
  );

  return {
    name: serializeFieldValue(data.name ?? ""),
    "comment-body": commentBody,
    ...dynamicFields,
  };
}

/**
 * Build a CSV string from headers and rows.
 */
function buildCsvContent(headers: string[], rows: string[][]): string {
  const lines = [
    headers.map(escapeCsvValue).join(","),
    ...rows.map((row) => row.map(escapeCsvValue).join(",")),
  ];
  return `${lines.join("\n")}\n`;
}

/**
 * Convert a string to PascalCase for use as a Firestore document ID.
 * Non-alphanumeric characters are treated as word separators.
 */
function toPascalCase(str: string): string {
  return str
    .trim()
    .split(/[^a-zA-Z0-9]+/)
    .filter((word) => word.length > 0)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join("");
}

const FIRESTORE_ALREADY_EXISTS = 6;

/**
 * Create an event document under a readable ID derived from its name.
 * Uses create() so an existing event (and its participants) can never be
 * overwritten; a name collision gets a random suffix instead.
 */
async function createEventDocument(
  collection: FirebaseFirestore.CollectionReference,
  eventName: string,
  docData: Record<string, unknown>,
): Promise<FirebaseFirestore.DocumentReference> {
  const baseId = toPascalCase(eventName);
  if (baseId) {
    const docRef = collection.doc(baseId);
    try {
      await docRef.create(docData);
      return docRef;
    } catch (error) {
      if ((error as { code?: unknown }).code !== FIRESTORE_ALREADY_EXISTS) {
        throw error;
      }
    }
  }

  const randomId = collection.doc().id;
  const docRef = collection.doc(baseId ? `${baseId}-${randomId}` : randomId);
  await docRef.create(docData);
  return docRef;
}

/**
 * Get elicitation collection name with environment suffix
 */
function getElicitationCollectionName(env: string): string {
  const baseName = "elicitation_bot_events";
  return env === "production" ? baseName : `${baseName}_dev`;
}

/**
 * Get elicitation events owned by the authenticated user
 * Returns events with participant counts, sorted by created date (newest first)
 *
 * Requires: authMiddleware()
 * Requires: event_organizer role
 */
/**
 * Helper function to build event summary from Firestore document
 */
async function buildEventSummary(
  doc: FirebaseFirestore.DocumentSnapshot,
  userId: string,
): Promise<ElicitationEventSummary> {
  const data = doc.data();
  if (!data) {
    throw new Error("Document data is undefined");
  }

  // Count participants in the subcollection
  const participantsSnapshot = await doc.ref
    .collection("participants")
    .count()
    .get();
  const responderCount = participantsSnapshot.data().count;

  // Find all reports linked to this event via elicitationEventId
  const linkedReportsSnapshot = await db
    .collection(getCollectionName("REPORT_REF"))
    .where("elicitationEventId", "==", doc.id)
    .get();
  const reportIds = linkedReportsSnapshot.docs.map((d) => d.id);

  return {
    id: doc.id,
    eventName: data.event_name || "",
    description: data.description,
    ownerUserId: data.owner_user_id || userId,
    responderCount,
    createdAt: data.created_at?.toDate() || new Date(),
    startDate: data.start_date?.toDate(),
    endDate: data.end_date?.toDate(),
    status: data.status,
    mode: data.mode,
    whatsappLink: data.whatsapp_link,
    mainQuestion: data.main_question,
    questions: data.questions,
    followUpQuestions: data.follow_up_questions,
    initialMessage: data.initial_message,
    completionMessage: data.completion_message,
    reportId: data.report_id,
    reportIds: reportIds.length > 0 ? reportIds : undefined,
    expectedParticipantCount: data.expected_participant_count,
    schemaVersion: data.schema_version,
    eventInitialized: data.event_initialized,
  };
}

export async function getElicitationEvents(
  req: RequestWithAuth,
  res: Response,
): Promise<void> {
  try {
    const decodedUser = req.auth;
    const userId = decodedUser.uid;

    // Check feature flag
    const featureEnabled = await isFeatureEnabled(
      FEATURE_FLAGS.ELICITATION_ENABLED,
      { userId },
    );
    if (!featureEnabled) {
      sendErrorByCode(res, ERROR_CODES.AUTH_UNAUTHORIZED, elicitationLogger);
      return;
    }

    // Get user document to check roles
    const userRef = db.collection(getCollectionName("USERS")).doc(userId);
    const userDoc = await userRef.get();

    if (!userDoc.exists) {
      elicitationLogger.warn({ userId }, "User document not found");
      sendErrorByCode(res, ERROR_CODES.USER_NOT_FOUND, elicitationLogger);
      return;
    }

    const userData = userDoc.data();
    const roles = userData?.roles || [];

    // Check for event_organizer role
    if (!isEventOrganizer(roles)) {
      elicitationLogger.warn(
        { userId, roles },
        "User missing event_organizer role",
      );
      sendErrorByCode(res, ERROR_CODES.AUTH_UNAUTHORIZED, elicitationLogger);
      return;
    }

    // Query elicitation events by owner_user_id
    const collectionName = getElicitationCollectionName(
      req.context.env.NODE_ENV,
    );
    const eventsSnapshot = await db
      .collection(collectionName)
      .where("owner_user_id", "==", userId)
      .get();

    // Build event summaries with participant counts
    const events: ElicitationEventSummary[] = await Promise.all(
      eventsSnapshot.docs.map((doc) => buildEventSummary(doc, userId)),
    );

    // Sort by createdAt, newest first
    events.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());

    // Validate response schema
    const validatedResponse = api.elicitationEventsResponse.parse({ events });

    elicitationLogger.info(
      { userId, eventCount: events.length },
      "Elicitation events retrieved",
    );

    res.json(validatedResponse);
  } catch (error) {
    elicitationLogger.error({ error }, "Failed to get elicitation events");
    sendErrorByCode(res, ERROR_CODES.INTERNAL_ERROR, elicitationLogger);
  }
}

/**
 * Download participant response data for a single elicitation event as CSV.
 *
 * Requires: authMiddleware()
 * Requires: event_organizer role
 * Requires: User must own the event
 */
export async function downloadElicitationEventCsv(
  req: RequestWithAuth,
  res: Response,
): Promise<void> {
  try {
    const decodedUser = req.auth;
    const userId = decodedUser.uid;
    const eventId = req.params.id;

    // Check feature flag
    const featureEnabled = await isFeatureEnabled(
      FEATURE_FLAGS.ELICITATION_ENABLED,
      { userId },
    );
    if (!featureEnabled) {
      sendErrorByCode(res, ERROR_CODES.AUTH_UNAUTHORIZED, elicitationLogger);
      return;
    }

    if (!eventId) {
      elicitationLogger.warn({ userId }, "Event ID not provided");
      sendErrorByCode(res, ERROR_CODES.INVALID_REQUEST, elicitationLogger);
      return;
    }

    // Get user document to check roles
    const userRef = db.collection(getCollectionName("USERS")).doc(userId);
    const userDoc = await userRef.get();

    if (!userDoc.exists) {
      elicitationLogger.warn({ userId }, "User document not found");
      sendErrorByCode(res, ERROR_CODES.USER_NOT_FOUND, elicitationLogger);
      return;
    }

    const userData = userDoc.data();
    const roles = userData?.roles || [];

    if (!isEventOrganizer(roles)) {
      elicitationLogger.warn(
        { userId, roles },
        "User missing event_organizer role",
      );
      sendErrorByCode(res, ERROR_CODES.AUTH_UNAUTHORIZED, elicitationLogger);
      return;
    }

    // Get event document
    const collectionName = getElicitationCollectionName(
      req.context.env.NODE_ENV,
    );
    const eventDoc = await db.collection(collectionName).doc(eventId).get();

    if (!eventDoc.exists) {
      elicitationLogger.warn({ userId, eventId }, "Event not found");
      sendErrorByCode(res, ERROR_CODES.REPORT_NOT_FOUND, elicitationLogger);
      return;
    }

    // Verify ownership
    const eventData = eventDoc.data();
    if (eventData?.owner_user_id !== userId) {
      elicitationLogger.warn(
        { userId, eventId, ownerId: eventData?.owner_user_id },
        "User does not own this event",
      );
      sendErrorByCode(res, ERROR_CODES.AUTH_UNAUTHORIZED, elicitationLogger);
      return;
    }

    // Fetch all participant documents
    const participantsSnapshot = await eventDoc.ref
      .collection("participants")
      .get();

    const rows = participantsSnapshot.docs
      .filter((doc) => doc.id !== "info")
      .map((doc) => participantDocToRow(doc.data()))
      .filter((row) => row["comment-body"]?.trim());

    const dynamicColumns = [
      ...new Set(rows.flatMap((row) => Object.keys(row))),
    ].sort();
    const headers = ["comment-id", ...dynamicColumns];

    const csvRows = rows.map((row, index) => [
      String(index + 1),
      ...dynamicColumns.map((key) => row[key] ?? ""),
    ]);

    const csvContent = buildCsvContent(headers, csvRows);

    // Build a filesystem-safe filename from the event name
    const eventName = String(eventData?.event_name ?? eventId);
    const safeFilename = eventName
      .replace(/[^a-zA-Z0-9\s-_]/g, "")
      .trim()
      .replace(/\s+/g, "_")
      .substring(0, 60);

    elicitationLogger.info(
      { userId, eventId, participantCount: rows.length },
      "Elicitation event CSV downloaded",
    );

    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${safeFilename}_responses.csv"`,
    );
    res.send(csvContent);
  } catch (error) {
    elicitationLogger.error({ error }, "Failed to download elicitation CSV");
    sendErrorByCode(res, ERROR_CODES.INTERNAL_ERROR, elicitationLogger);
  }
}

/**
 * Generate a report from participant data for an elicitation event.
 * Fetches participant responses, converts to SourceRow format, creates a report,
 * and associates the report ID with the event.
 *
 * Requires: authMiddleware()
 * Requires: event_organizer role
 * Requires: User must own the event
 */
export async function generateReportForEvent(
  req: RequestWithAuth,
  res: Response,
): Promise<void> {
  try {
    const decodedUser = req.auth;
    const userId = decodedUser.uid;
    const eventId = req.params.id;

    // Check feature flag
    const featureEnabled = await isFeatureEnabled(
      FEATURE_FLAGS.ELICITATION_ENABLED,
      { userId },
    );
    if (!featureEnabled) {
      sendErrorByCode(res, ERROR_CODES.AUTH_UNAUTHORIZED, elicitationLogger);
      return;
    }

    if (!eventId) {
      elicitationLogger.warn({ userId }, "Event ID not provided");
      sendErrorByCode(res, ERROR_CODES.INVALID_REQUEST, elicitationLogger);
      return;
    }

    // Get user document to check roles
    const userRef = db.collection(getCollectionName("USERS")).doc(userId);
    const userDoc = await userRef.get();

    if (!userDoc.exists) {
      elicitationLogger.warn({ userId }, "User document not found");
      sendErrorByCode(res, ERROR_CODES.USER_NOT_FOUND, elicitationLogger);
      return;
    }

    const userData = userDoc.data();
    const roles = userData?.roles || [];

    if (!isEventOrganizer(roles)) {
      elicitationLogger.warn(
        { userId, roles },
        "User missing event_organizer role",
      );
      sendErrorByCode(res, ERROR_CODES.AUTH_UNAUTHORIZED, elicitationLogger);
      return;
    }

    // Get event document
    const collectionName = getElicitationCollectionName(
      req.context.env.NODE_ENV,
    );
    const eventDoc = await db.collection(collectionName).doc(eventId).get();

    if (!eventDoc.exists) {
      elicitationLogger.warn({ userId, eventId }, "Event not found");
      sendErrorByCode(res, ERROR_CODES.REPORT_NOT_FOUND, elicitationLogger);
      return;
    }

    // Verify ownership
    const eventData = eventDoc.data();
    if (eventData?.owner_user_id !== userId) {
      elicitationLogger.warn(
        { userId, eventId, ownerId: eventData?.owner_user_id },
        "User does not own this event",
      );
      sendErrorByCode(res, ERROR_CODES.AUTH_UNAUTHORIZED, elicitationLogger);
      return;
    }

    // Fetch all participant documents
    const participantsSnapshot = await eventDoc.ref
      .collection("participants")
      .get();

    const participantRows = participantsSnapshot.docs
      .filter((doc) => doc.id !== "info")
      .map((doc) => participantDocToRow(doc.data()));

    // Convert to SourceRow format, filtering out empty comments
    const sourceRows: schema.SourceRow[] = participantRows
      .filter((row) => row["comment-body"]?.trim())
      .map((row, i) => {
        const sr: schema.SourceRow = {
          id: `cm${i}`,
          comment: row["comment-body"],
        };
        if (row["name"]) {
          sr.interview = row["name"];
        }
        return sr;
      });

    if (sourceRows.length === 0) {
      elicitationLogger.warn(
        { userId, eventId },
        "No participant responses found for report generation",
      );
      sendErrorByCode(res, ERROR_CODES.INVALID_REQUEST, elicitationLogger);
      return;
    }

    if ((calculateDataSize(sourceRows) ?? 0) > MAX_EVENT_REPORT_BYTES) {
      sendErrorByCode(res, ERROR_CODES.CSV_TOO_LARGE, elicitationLogger);
      return;
    }

    // Add anonymous names to participants without names
    const dataWithNames = addAnonymousNames({ data: sourceRows });

    // Build userConfig from event data + default prompts
    const eventName = String(eventData?.event_name || "Study Report");
    const eventDescription = String(
      eventData?.description || eventData?.event_name || "Study Report",
    );
    const userConfig: schema.LLMUserConfig = {
      title: eventName,
      description: eventDescription,
      systemInstructions: prompts.defaultSystemPrompt,
      clusteringInstructions: prompts.defaultClusteringPrompt,
      extractionInstructions: prompts.defaultExtractionPrompt,
      dedupInstructions: prompts.defaultDedupPrompt,
      summariesInstructions: prompts.defaultSummariesPrompt,
      cruxInstructions: prompts.defaultCruxPrompt,
      cruxesEnabled: false,
      bridgingEnabled: false,
      outputLanguage: "English",
      isPublic: false,
    };

    // Generate a new reportId
    const reportId = db.collection(getCollectionName("REPORT_REF")).doc().id;

    // Create storage placeholder
    const storage = createStorage(req.context.env);
    const { jsonUrl } = await createAndSaveReport(storage, reportId);

    // Create Firebase documents
    const { firebaseJobId, reportId: createdReportId } =
      await createUserDocuments(
        decodedUser,
        userConfig,
        jsonUrl,
        reportId,
        eventId,
      );

    if (!firebaseJobId) throw new Error("Failed to create firebase job");
    if (!createdReportId) throw new Error("Failed to create report reference");

    // Build and enqueue the pipeline job
    const processedData: schema.SourceRow[] = dataWithNames.data.map(
      (row, i) => ({
        ...row,
        id: row.id || `cm${i}`,
      }),
    );

    const pipelineJob = buildPipelineJob(
      decodedUser,
      userConfig,
      { ...userConfig, data: processedData },
      { firebaseJobId, reportId, jsonUrl, model: "gpt-4o-mini" },
    );

    await nodeWorkerQueue.enqueue(pipelineJob, {});

    const reportUrl = new URL(
      `report/${reportId}`,
      req.context.env.CLIENT_BASE_URL,
    ).toString();

    elicitationLogger.info(
      { userId, eventId, reportId, participantCount: sourceRows.length },
      "Report generation started for elicitation event",
    );

    res.json({ reportId, reportUrl });
  } catch (error) {
    elicitationLogger.error(
      { error },
      "Failed to generate report for elicitation event",
    );
    sendErrorByCode(res, ERROR_CODES.INTERNAL_ERROR, elicitationLogger);
  }
}

/**
 * Get a single elicitation event by ID
 * Returns event details with participant count
 *
 * Requires: authMiddleware()
 * Requires: event_organizer role
 * Requires: User must own the event
 */
export async function getElicitationEvent(
  req: RequestWithAuth,
  res: Response,
): Promise<void> {
  try {
    const decodedUser = req.auth;
    const userId = decodedUser.uid;
    const eventId = req.params.id;

    // Check feature flag
    const featureEnabled = await isFeatureEnabled(
      FEATURE_FLAGS.ELICITATION_ENABLED,
      { userId },
    );
    if (!featureEnabled) {
      sendErrorByCode(res, ERROR_CODES.AUTH_UNAUTHORIZED, elicitationLogger);
      return;
    }

    if (!eventId) {
      elicitationLogger.warn({ userId }, "Event ID not provided");
      sendErrorByCode(res, ERROR_CODES.INVALID_REQUEST, elicitationLogger);
      return;
    }

    // Get user document to check roles
    const userRef = db.collection(getCollectionName("USERS")).doc(userId);
    const userDoc = await userRef.get();

    if (!userDoc.exists) {
      elicitationLogger.warn({ userId }, "User document not found");
      sendErrorByCode(res, ERROR_CODES.USER_NOT_FOUND, elicitationLogger);
      return;
    }

    const userData = userDoc.data();
    const roles = userData?.roles || [];

    // Check for event_organizer role
    if (!isEventOrganizer(roles)) {
      elicitationLogger.warn(
        { userId, roles },
        "User missing event_organizer role",
      );
      sendErrorByCode(res, ERROR_CODES.AUTH_UNAUTHORIZED, elicitationLogger);
      return;
    }

    // Get event document
    const collectionName = getElicitationCollectionName(
      req.context.env.NODE_ENV,
    );
    const eventDoc = await db.collection(collectionName).doc(eventId).get();

    if (!eventDoc.exists) {
      elicitationLogger.warn({ userId, eventId }, "Event not found");
      sendErrorByCode(res, ERROR_CODES.REPORT_NOT_FOUND, elicitationLogger);
      return;
    }

    // Verify ownership
    const eventData = eventDoc.data();
    if (eventData?.owner_user_id !== userId) {
      elicitationLogger.warn(
        { userId, eventId, ownerId: eventData?.owner_user_id },
        "User does not own this event",
      );
      sendErrorByCode(res, ERROR_CODES.AUTH_UNAUTHORIZED, elicitationLogger);
      return;
    }

    // Build event summary
    const event = await buildEventSummary(eventDoc, userId);

    elicitationLogger.info({ userId, eventId }, "Elicitation event retrieved");

    res.json({ event });
  } catch (error) {
    elicitationLogger.error({ error }, "Failed to get elicitation event");
    sendErrorByCode(res, ERROR_CODES.INTERNAL_ERROR, elicitationLogger);
  }
}

/**
 * Create a new elicitation event (study).
 * The owner is set to the authenticated user.
 *
 * Requires: authMiddleware()
 * Requires: event_organizer role
 */
export async function createElicitationEvent(
  req: RequestWithAuth,
  res: Response,
): Promise<void> {
  try {
    const decodedUser = req.auth;
    const userId = decodedUser.uid;

    // Check feature flag
    const featureEnabled = await isFeatureEnabled(
      FEATURE_FLAGS.ELICITATION_ENABLED,
      { userId },
    );
    if (!featureEnabled) {
      sendErrorByCode(res, ERROR_CODES.AUTH_UNAUTHORIZED, elicitationLogger);
      return;
    }

    // Get user document to check roles
    const userRef = db.collection(getCollectionName("USERS")).doc(userId);
    const userDoc = await userRef.get();

    if (!userDoc.exists) {
      elicitationLogger.warn({ userId }, "User document not found");
      sendErrorByCode(res, ERROR_CODES.USER_NOT_FOUND, elicitationLogger);
      return;
    }

    const userData = userDoc.data();
    const roles = userData?.roles || [];

    if (!isEventOrganizer(roles)) {
      elicitationLogger.warn(
        { userId, roles },
        "User missing event_organizer role",
      );
      sendErrorByCode(res, ERROR_CODES.AUTH_UNAUTHORIZED, elicitationLogger);
      return;
    }

    const body = api.createElicitationEventRequest.parse(req.body);

    const collectionName = getElicitationCollectionName(
      req.context.env.NODE_ENV,
    );
    const now = new Date();

    const docData: Record<string, unknown> = {
      event_name: body.eventName,
      owner_user_id: userId,
      created_at: admin.firestore.Timestamp.fromDate(now),
      mode: body.mode,
    };

    if (body.description !== undefined) docData.description = body.description;
    if (body.startDate !== undefined)
      docData.start_date = new Date(`${body.startDate}T01:00:00Z`);
    if (body.endDate !== undefined)
      docData.end_date = new Date(`${body.endDate}T01:00:00Z`);
    if (body.mainQuestion !== undefined)
      docData.main_question = body.mainQuestion;
    if (body.questions !== undefined)
      docData.questions = body.questions.map((text, index) => ({
        id: index,
        text,
        asked_count: 0,
      }));
    const defaultFollowUpQuestions = [
      "Can you elaborate on what stood out to you the most about X?",
      "How did X make you feel, and why do you think that is?",
      "What aspects of X do you think work well, and what could be improved?",
      "Can you share an example or experience that relates to your impression of X?",
      "What specific elements of X influenced your thoughts the most?",
      "Did anything about X surprise you or challenge your expectations?",
      "If you were to explain X to someone else, how would you describe it?",
      "What additional context or information do you think would be helpful when discussing X?",
      "Are there any aspects of X that you think are being overlooked or under-discussed?",
      "What would you recommend as the next step or action based on your impressions of X?",
      "Do you think X aligns with your initial expectations? Why or why not?",
      "What do you think could be added to X to make it more engaging or effective?",
      "How does X compare to similar experiences or ideas you've encountered before?",
      "What questions or concerns come to mind when you think about X?",
      "If you had to summarize your overall impression of X in one sentence, what would it be?",
    ];
    const followUpQuestions =
      body.followUpQuestions ??
      (body.mode === "followup" ? defaultFollowUpQuestions : undefined);
    if (followUpQuestions !== undefined)
      docData.follow_up_questions = {
        enabled: true,
        questions: followUpQuestions,
      };
    if (body.initialMessage !== undefined)
      docData.initial_message = body.initialMessage;
    if (body.completionMessage !== undefined)
      docData.completion_message = body.completionMessage;
    if (body.expectedParticipantCount !== undefined)
      docData.expected_participant_count = body.expectedParticipantCount;
    docData.event_initialized = false;

    const docRef = await createEventDocument(
      db.collection(collectionName),
      body.eventName,
      docData,
    );

    const eventDoc = await docRef.get();
    const event = await buildEventSummary(eventDoc, userId);

    const validatedResponse = api.createElicitationEventResponse.parse({
      event,
    });

    elicitationLogger.info(
      { userId, eventId: docRef.id },
      "Elicitation event created",
    );

    res.status(201).json(validatedResponse);
  } catch (error) {
    elicitationLogger.error({ error }, "Failed to create elicitation event");
    sendErrorByCode(res, ERROR_CODES.INTERNAL_ERROR, elicitationLogger);
  }
}

/**
 * Launch an elicitation event by setting event_initialized to true.
 *
 * Requires: authMiddleware()
 * Requires: event_organizer role
 * Requires: User must own the event
 */
export async function launchElicitationEvent(
  req: RequestWithAuth,
  res: Response,
): Promise<void> {
  try {
    const decodedUser = req.auth;
    const userId = decodedUser.uid;
    const eventId = req.params.id;

    // Check feature flag
    const featureEnabled = await isFeatureEnabled(
      FEATURE_FLAGS.ELICITATION_ENABLED,
      { userId },
    );
    if (!featureEnabled) {
      sendErrorByCode(res, ERROR_CODES.AUTH_UNAUTHORIZED, elicitationLogger);
      return;
    }

    if (!eventId) {
      elicitationLogger.warn({ userId }, "Event ID not provided");
      sendErrorByCode(res, ERROR_CODES.INVALID_REQUEST, elicitationLogger);
      return;
    }

    // Get user document to check roles
    const userRef = db.collection(getCollectionName("USERS")).doc(userId);
    const userDoc = await userRef.get();

    if (!userDoc.exists) {
      elicitationLogger.warn({ userId }, "User document not found");
      sendErrorByCode(res, ERROR_CODES.USER_NOT_FOUND, elicitationLogger);
      return;
    }

    const userData = userDoc.data();
    const roles = userData?.roles || [];

    if (!isEventOrganizer(roles)) {
      elicitationLogger.warn(
        { userId, roles },
        "User missing event_organizer role",
      );
      sendErrorByCode(res, ERROR_CODES.AUTH_UNAUTHORIZED, elicitationLogger);
      return;
    }

    const collectionName = getElicitationCollectionName(
      req.context.env.NODE_ENV,
    );
    const eventRef = db.collection(collectionName).doc(eventId);
    const eventDoc = await eventRef.get();

    if (!eventDoc.exists) {
      elicitationLogger.warn({ userId, eventId }, "Event not found");
      sendErrorByCode(res, ERROR_CODES.REPORT_NOT_FOUND, elicitationLogger);
      return;
    }

    const eventData = eventDoc.data();
    if (eventData?.owner_user_id !== userId) {
      elicitationLogger.warn(
        { userId, eventId, ownerId: eventData?.owner_user_id },
        "User does not own this event",
      );
      sendErrorByCode(res, ERROR_CODES.AUTH_UNAUTHORIZED, elicitationLogger);
      return;
    }

    await eventRef.update({ event_initialized: true });

    const updatedDoc = await eventRef.get();
    const event = await buildEventSummary(updatedDoc, userId);

    elicitationLogger.info({ userId, eventId }, "Elicitation event launched");

    res.json({ event });
  } catch (error) {
    elicitationLogger.error({ error }, "Failed to launch elicitation event");
    sendErrorByCode(res, ERROR_CODES.INTERNAL_ERROR, elicitationLogger);
  }
}

/**
 * Update an elicitation event. Only allowed when the event has not been launched
 * (event_initialized is false or unset).
 *
 * Requires: authMiddleware()
 * Requires: event_organizer role
 * Requires: User must own the event
 * Requires: Event must be in waiting state (not launched)
 */
export async function updateElicitationEvent(
  req: RequestWithAuth,
  res: Response,
): Promise<void> {
  try {
    const decodedUser = req.auth;
    const userId = decodedUser.uid;
    const eventId = req.params.id;

    const featureEnabled = await isFeatureEnabled(
      FEATURE_FLAGS.ELICITATION_ENABLED,
      { userId },
    );
    if (!featureEnabled) {
      sendErrorByCode(res, ERROR_CODES.AUTH_UNAUTHORIZED, elicitationLogger);
      return;
    }

    if (!eventId) {
      elicitationLogger.warn({ userId }, "Event ID not provided");
      sendErrorByCode(res, ERROR_CODES.INVALID_REQUEST, elicitationLogger);
      return;
    }

    const userRef = db.collection(getCollectionName("USERS")).doc(userId);
    const userDoc = await userRef.get();

    if (!userDoc.exists) {
      elicitationLogger.warn({ userId }, "User document not found");
      sendErrorByCode(res, ERROR_CODES.USER_NOT_FOUND, elicitationLogger);
      return;
    }

    const userData = userDoc.data();
    const roles = userData?.roles || [];

    if (!isEventOrganizer(roles)) {
      elicitationLogger.warn(
        { userId, roles },
        "User missing event_organizer role",
      );
      sendErrorByCode(res, ERROR_CODES.AUTH_UNAUTHORIZED, elicitationLogger);
      return;
    }

    const collectionName = getElicitationCollectionName(
      req.context.env.NODE_ENV,
    );
    const eventRef = db.collection(collectionName).doc(eventId);
    const eventDoc = await eventRef.get();

    if (!eventDoc.exists) {
      elicitationLogger.warn({ userId, eventId }, "Event not found");
      sendErrorByCode(res, ERROR_CODES.REPORT_NOT_FOUND, elicitationLogger);
      return;
    }

    const eventData = eventDoc.data();
    if (eventData?.owner_user_id !== userId) {
      elicitationLogger.warn(
        { userId, eventId, ownerId: eventData?.owner_user_id },
        "User does not own this event",
      );
      sendErrorByCode(res, ERROR_CODES.AUTH_UNAUTHORIZED, elicitationLogger);
      return;
    }

    if (eventData?.event_initialized === true) {
      elicitationLogger.warn(
        { userId, eventId },
        "Cannot edit a launched event",
      );
      sendErrorByCode(res, ERROR_CODES.INVALID_REQUEST, elicitationLogger);
      return;
    }

    const body = api.updateElicitationEventRequest.parse(req.body);

    const updates: Record<string, unknown> = {};
    if (body.eventName !== undefined) updates.event_name = body.eventName;
    if (body.description !== undefined) updates.description = body.description;
    if (body.startDate !== undefined)
      updates.start_date = new Date(`${body.startDate}T01:00:00Z`);
    if (body.endDate !== undefined)
      updates.end_date = new Date(`${body.endDate}T01:00:00Z`);
    if (body.mode !== undefined) updates.mode = body.mode;
    if (body.mainQuestion !== undefined)
      updates.main_question = body.mainQuestion;
    if (body.questions !== undefined)
      updates.questions = body.questions.map((text, index) => ({
        id: index,
        text,
        asked_count: 0,
      }));
    if (body.followUpQuestions !== undefined)
      updates.follow_up_questions = {
        enabled: true,
        questions: body.followUpQuestions,
      };
    if (body.initialMessage !== undefined)
      updates.initial_message = body.initialMessage;
    if (body.completionMessage !== undefined)
      updates.completion_message = body.completionMessage;
    if (body.expectedParticipantCount !== undefined)
      updates.expected_participant_count = body.expectedParticipantCount;

    await eventRef.update(updates);

    const updatedDoc = await eventRef.get();
    const event = await buildEventSummary(updatedDoc, userId);

    elicitationLogger.info({ userId, eventId }, "Elicitation event updated");

    res.json({ event });
  } catch (error) {
    elicitationLogger.error({ error }, "Failed to update elicitation event");
    sendErrorByCode(res, ERROR_CODES.INTERNAL_ERROR, elicitationLogger);
  }
}

/**
 * Stop an elicitation event by setting event_initialized to false.
 *
 * Requires: authMiddleware()
 * Requires: event_organizer role
 * Requires: User must own the event
 */
export async function stopElicitationEvent(
  req: RequestWithAuth,
  res: Response,
): Promise<void> {
  try {
    const decodedUser = req.auth;
    const userId = decodedUser.uid;
    const eventId = req.params.id;

    const featureEnabled = await isFeatureEnabled(
      FEATURE_FLAGS.ELICITATION_ENABLED,
      { userId },
    );
    if (!featureEnabled) {
      sendErrorByCode(res, ERROR_CODES.AUTH_UNAUTHORIZED, elicitationLogger);
      return;
    }

    if (!eventId) {
      elicitationLogger.warn({ userId }, "Event ID not provided");
      sendErrorByCode(res, ERROR_CODES.INVALID_REQUEST, elicitationLogger);
      return;
    }

    const userRef = db.collection(getCollectionName("USERS")).doc(userId);
    const userDoc = await userRef.get();

    if (!userDoc.exists) {
      elicitationLogger.warn({ userId }, "User document not found");
      sendErrorByCode(res, ERROR_CODES.USER_NOT_FOUND, elicitationLogger);
      return;
    }

    const userData = userDoc.data();
    const roles = userData?.roles || [];

    if (!isEventOrganizer(roles)) {
      elicitationLogger.warn(
        { userId, roles },
        "User missing event_organizer role",
      );
      sendErrorByCode(res, ERROR_CODES.AUTH_UNAUTHORIZED, elicitationLogger);
      return;
    }

    const collectionName = getElicitationCollectionName(
      req.context.env.NODE_ENV,
    );
    const eventRef = db.collection(collectionName).doc(eventId);
    const eventDoc = await eventRef.get();

    if (!eventDoc.exists) {
      elicitationLogger.warn({ userId, eventId }, "Event not found");
      sendErrorByCode(res, ERROR_CODES.REPORT_NOT_FOUND, elicitationLogger);
      return;
    }

    const eventData = eventDoc.data();
    if (eventData?.owner_user_id !== userId) {
      elicitationLogger.warn(
        { userId, eventId, ownerId: eventData?.owner_user_id },
        "User does not own this event",
      );
      sendErrorByCode(res, ERROR_CODES.AUTH_UNAUTHORIZED, elicitationLogger);
      return;
    }

    await eventRef.update({ event_initialized: false });

    const updatedDoc = await eventRef.get();
    const event = await buildEventSummary(updatedDoc, userId);

    elicitationLogger.info({ userId, eventId }, "Elicitation event stopped");

    res.json({ event });
  } catch (error) {
    elicitationLogger.error({ error }, "Failed to stop elicitation event");
    sendErrorByCode(res, ERROR_CODES.INTERNAL_ERROR, elicitationLogger);
  }
}
