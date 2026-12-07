// AWS Lambda handler for payment events arriving on an SQS queue. Uses the same ingest path as the API.
import { Container, createContainer } from '../container';

/** Minimal SQS shapes, so the handler has no dependency on aws-lambda typings. */
export interface SqsRecord {
  messageId: string;
  body: string;
}

export interface SqsEvent {
  Records: SqsRecord[];
}

export interface SqsBatchResponse {
  batchItemFailures: { itemIdentifier: string }[];
}

let cached: Promise<Container> | undefined;

/**
 * Lambda entry point for processor events delivered through SQS (event source mapping with
 * ReportBatchItemFailures). Invalid payloads are logged as INVALID deliveries and acknowledged (retrying
 * cannot fix them); infrastructure errors are reported as item failures so SQS redelivers them, which is
 * safe because ingest is idempotent.
 */
export async function handlePaymentEvent(event: SqsEvent, container?: Container): Promise<SqsBatchResponse> {
  const resolved = container ?? (await (cached ??= createContainer()));
  const batchItemFailures: { itemIdentifier: string }[] = [];

  for (const record of event.Records) {
    try {
      let body: unknown;

      try {
        body = JSON.parse(record.body);
      } catch {
        body = { unparseable: record.body };
      }

      const result = await resolved.ingest.ingest(body);

      if (result.delivery === 'INVALID') {
        console.warn(
          JSON.stringify({
            msg: 'invalid payment event',
            messageId: record.messageId,
            detail: result.detail,
          }),
        );
      }
    } catch (error) {
      console.error(
        JSON.stringify({
          msg: 'ingest failed, will retry',
          messageId: record.messageId,
          error: String(error),
        }),
      );
      batchItemFailures.push({ itemIdentifier: record.messageId });
    }
  }

  return { batchItemFailures };
}
