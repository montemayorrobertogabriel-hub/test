import { APIGatewayProxyHandlerV2 } from "aws-lambda";
import { z } from "zod";
import { createResponse } from "./chime-utils";
import { createMeeting, CreateMeetingSchema } from "./chime-create-meeting";
import {
  createMeetingWithAttendees,
  CreateMeetingWithAttendeesSchema,
} from "./chime-create-meeting-with-attendees";
import { getMeeting } from "./chime-get-meeting";
import { listMeetings } from "./chime-list-meetings";
import { deleteMeeting } from "./chime-delete-meeting";
import { createAttendee, CreateAttendeeSchema } from "./chime-create-attendee";
import {
  batchCreateAttendees,
  BatchCreateAttendeeSchema,
} from "./chime-batch-create-attendees";
import { getAttendee } from "./chime-get-attendee";
import { listAttendees } from "./chime-list-attendees";
import { deleteAttendee } from "./chime-delete-attendee";

// Main Handler
export const handler: APIGatewayProxyHandlerV2 = async (event) => {
  try {
    const method = event.requestContext.http.method;
    const path = event.rawPath;

    // Health check
    if (path === "/health") {
      return createResponse(200, { status: "healthy" });
    }

    // POST /api/v1/meetings
    if (path.match(/\/api\/v1\/meetings$/) && method === "POST") {
      const body = JSON.parse(event.body || "{}");
      const validated = CreateMeetingSchema.parse(body);
      const meeting = await createMeeting(validated);
      return createResponse(201, meeting);
    }

    // POST /api/v1/meetings/with-attendees
    if (
      path.match(/\/api\/v1\/meetings\/with-attendees$/) &&
      method === "POST"
    ) {
      const body = JSON.parse(event.body || "{}");
      const validated = CreateMeetingWithAttendeesSchema.parse(body);
      const result = await createMeetingWithAttendees(validated);
      return createResponse(201, result);
    }

    // GET /api/v1/meetings
    if (path.match(/\/api\/v1\/meetings$/) && method === "GET") {
      const meetings = await listMeetings();
      return createResponse(200, { items: meetings });
    }

    // GET /api/v1/meetings/:meetingId
    if (path.match(/\/api\/v1\/meetings\/[\w-]+$/) && method === "GET") {
      const meetingId = path.split("/").pop()!;
      const meeting = await getMeeting(meetingId);
      if (!meeting) {
        return createResponse(404, { error: "Meeting not found" });
      }
      return createResponse(200, meeting);
    }

    // DELETE /api/v1/meetings/:meetingId
    if (path.match(/\/api\/v1\/meetings\/[\w-]+$/) && method === "DELETE") {
      const meetingId = path.split("/").pop()!;
      await deleteMeeting(meetingId);
      return createResponse(200, { message: "Meeting deleted" });
    }

    // POST /api/v1/meetings/:meetingId/attendees
    if (
      path.match(/\/api\/v1\/meetings\/[\w-]+\/attendees$/) &&
      method === "POST"
    ) {
      const meetingId = path.split("/")[4];
      const body = JSON.parse(event.body || "{}");
      const validated = CreateAttendeeSchema.parse(body);
      const attendee = await createAttendee(meetingId, validated);
      return createResponse(201, attendee);
    }

    // POST /api/v1/meetings/:meetingId/attendees/batch
    if (
      path.match(/\/api\/v1\/meetings\/[\w-]+\/attendees\/batch$/) &&
      method === "POST"
    ) {
      const meetingId = path.split("/")[4];
      const body = JSON.parse(event.body || "{}");
      const validated = BatchCreateAttendeeSchema.parse(body);
      const attendees = await batchCreateAttendees(meetingId, validated);
      return createResponse(201, attendees);
    }

    // GET /api/v1/meetings/:meetingId/attendees
    if (
      path.match(/\/api\/v1\/meetings\/[\w-]+\/attendees$/) &&
      method === "GET"
    ) {
      const meetingId = path.split("/")[4];
      const attendees = await listAttendees(meetingId);
      return createResponse(200, { items: attendees });
    }

    // GET /api/v1/meetings/:meetingId/attendees/:attendeeId
    if (
      path.match(/\/api\/v1\/meetings\/[\w-]+\/attendees\/[\w-]+$/) &&
      method === "GET"
    ) {
      const parts = path.split("/");
      const meetingId = parts[4];
      const attendeeId = parts[6];
      const attendee = await getAttendee(meetingId, attendeeId);
      if (!attendee) {
        return createResponse(404, { error: "Attendee not found" });
      }
      return createResponse(200, attendee);
    }

    // DELETE /api/v1/meetings/:meetingId/attendees/:attendeeId
    if (
      path.match(/\/api\/v1\/meetings\/[\w-]+\/attendees\/[\w-]+$/) &&
      method === "DELETE"
    ) {
      const parts = path.split("/");
      const meetingId = parts[4];
      const attendeeId = parts[6];
      await deleteAttendee(meetingId, attendeeId);
      return createResponse(200, { message: "Attendee removed" });
    }

    return createResponse(404, { error: "Not found" });
  } catch (error: unknown) {
    // eslint-disable-next-line no-console
    console.error("Error:", error);

    if (error instanceof z.ZodError) {
      return createResponse(400, {
        error: "Validation error",
        details: error.issues,
      });
    }

    if (
      error instanceof Error &&
      error.name === "ConditionalCheckFailedException"
    ) {
      return createResponse(409, { error: "Conflict - resource was modified" });
    }

    return createResponse(500, { error: "Internal server error" });
  }
};
