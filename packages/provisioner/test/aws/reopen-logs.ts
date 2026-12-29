import { mockClient } from 'aws-sdk-client-mock';
import { CloudWatchLogsClient } from '@aws-sdk/client-cloudwatch-logs';

/** Mock of the CloudWatch Logs client used by the destroy check. Reset with the other mocks in the tests. */
export const cloudwatchLogs = mockClient(CloudWatchLogsClient);
