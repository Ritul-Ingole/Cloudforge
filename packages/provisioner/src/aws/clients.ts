import { CloudWatchLogsClient } from '@aws-sdk/client-cloudwatch-logs';
import { CodeBuildClient } from '@aws-sdk/client-codebuild';
import { EC2Client } from '@aws-sdk/client-ec2';
import { ECRClient } from '@aws-sdk/client-ecr';
import { ECSClient } from '@aws-sdk/client-ecs';
import { ResourceGroupsTaggingAPIClient } from '@aws-sdk/client-resource-groups-tagging-api';
import { S3Client } from '@aws-sdk/client-s3';
import { SSMClient } from '@aws-sdk/client-ssm';
import { STSClient } from '@aws-sdk/client-sts';
import type { AssumedCredentials } from './credentials.js';

/**
 * SDK clients for one operation. Every client receives the temporary role credentials explicitly, so none of them
 * falls back to the default credential chain (owner rule, CF-084).
 */
export type AwsClients = {
  sts: STSClient;
  s3: S3Client;
  ssm: SSMClient;
  codebuild: CodeBuildClient;
  ecs: ECSClient;
  ec2: EC2Client;
  ecr: ECRClient;
  logs: CloudWatchLogsClient;
  tagging: ResourceGroupsTaggingAPIClient;
};

export type AwsClientsFactory = (creds: AssumedCredentials, region: string) => AwsClients;

/** The real factory. The adapter calls it only after the live guard has passed. */
export function createAwsClients(creds: AssumedCredentials, region: string): AwsClients {
  const credentials = {
    accessKeyId: creds.accessKeyId,
    secretAccessKey: creds.secretAccessKey,
    sessionToken: creds.sessionToken,
    ...(creds.expiration === undefined ? {} : { expiration: creds.expiration }),
  };
  const config = { region, credentials };
  return {
    sts: new STSClient(config),
    s3: new S3Client(config),
    ssm: new SSMClient(config),
    codebuild: new CodeBuildClient(config),
    ecs: new ECSClient(config),
    ec2: new EC2Client(config),
    ecr: new ECRClient(config),
    logs: new CloudWatchLogsClient(config),
    tagging: new ResourceGroupsTaggingAPIClient(config),
  };
}

/**
 * The base client that calls `AssumeRole`. It is the only client that uses the default credential chain, because
 * the provisioner role is assumed with the worker's own identity.
 */
export function createBaseStsClient(region: string): STSClient {
  return new STSClient({ region });
}
