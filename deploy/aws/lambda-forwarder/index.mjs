import { KinesisClient, PutRecordsCommand } from '@aws-sdk/client-kinesis';

const MAX_PUT_RECORDS = 500;
const defaultClient = new KinesisClient({});

/**
 * Factory for testing and runtime reuse. Mirrors Kinesis records byte-for-byte
 * from the source CloudFront stream into TARGET_STREAM_NAME without mutation.
 */
export function createHandler({
  client = defaultClient,
  targetStreamName = process.env.TARGET_STREAM_NAME || 'logstalgia',
  retryDelayMs = 150,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  log = (obj) => console.log(JSON.stringify(obj)),
} = {}) {
  return async function handler(event) {
    const records = Array.isArray(event?.Records) ? event.Records : [];
    if (records.length === 0) {
      return { forwarded: 0, retried: 0, failed: 0 };
    }

    let forwarded = 0;
    let retried = 0;

    for (let offset = 0; offset < records.length; offset += MAX_PUT_RECORDS) {
      let entries = records.slice(offset, offset + MAX_PUT_RECORDS).map((r) => ({
        Data: Buffer.from(r.kinesis.data, 'base64'),
        PartitionKey: r.kinesis.partitionKey || 'cf',
      }));

      for (let attempt = 0; attempt < 2 && entries.length > 0; attempt += 1) {
        if (attempt > 0) {
          retried += entries.length;
          await sleep(retryDelayMs);
        }

        const res = await client.send(
          new PutRecordsCommand({ StreamName: targetStreamName, Records: entries }),
        );
        const failedCount = res.FailedRecordCount || 0;
        forwarded += entries.length - failedCount;

        if (failedCount === 0) {
          entries = [];
        } else {
          const results = Array.isArray(res.Records) ? res.Records : [];
          entries = entries.filter((_, i) => Boolean(results[i]?.ErrorCode));
        }
      }

      if (entries.length > 0) {
        const msg = `PutRecords failed for ${entries.length} record(s) after retry (target=${targetStreamName})`;
        log({ level: 'error', event: 'forward_partial_failure', failed: entries.length, forwarded, retried });
        throw new Error(msg);
      }
    }

    log({ level: 'info', event: 'forward_ok', targetStreamName, forwarded, retried, batchSize: records.length });
    return { forwarded, retried, failed: 0 };
  };
}

export const handler = createHandler();
