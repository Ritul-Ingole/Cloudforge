import type { GithubWebhookService } from '@cloudforge/application';
import { AppError, sha256Hex } from '@cloudforge/core';
import type { Response } from 'express';
import type { ApiDeps } from '../../deps.js';
import type { TypedRequest } from '../../http/route.js';
import { verifyGithubSignature } from './signature.js';

const DELIVERY_ID = /^[A-Za-z0-9-]{1,100}$/;
const EVENT_NAME = /^[a-z_]{1,60}$/;

function validationFailed(message: string): AppError {
  return new AppError('VALIDATION_FAILED', message, { details: [{ code: 'invalid', message }] });
}

/**
 * Handles `POST /v1/webhooks/github`. Checks run in a fixed order: GitHub configured (503), signature
 * over the raw bytes (401), delivery and event headers (400), JSON body (400). Neither the secret nor
 * the payload is logged or echoed; only the SHA-256 of the raw bytes is passed on for storage.
 *
 * @see docs/specs/REPO_INTELLIGENCE.md#10-webhook-handling
 */
export function githubWebhookHandler(deps: ApiDeps, service: GithubWebhookService) {
  return async (req: TypedRequest<unknown, unknown>, res: Response): Promise<void> => {
    const { github } = deps.config;
    if (!github.enabled) throw new AppError('GITHUB_NOT_CONFIGURED', 'GitHub is not configured.');

    // The raw parser only produces a Buffer for application/json on this exact path; anything else
    // arrives as a non-Buffer and fails the signature check like an empty body would.
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (!verifyGithubSignature(github.webhookSecret, raw, req.get('x-hub-signature-256'))) {
      throw new AppError('WEBHOOK_SIGNATURE_INVALID', 'The webhook signature is invalid.');
    }

    const deliveryId = req.get('x-github-delivery');
    if (deliveryId === undefined || !DELIVERY_ID.test(deliveryId)) {
      throw validationFailed('X-GitHub-Delivery is missing or invalid.');
    }
    const event = req.get('x-github-event');
    if (event === undefined || !EVENT_NAME.test(event)) {
      throw validationFailed('X-GitHub-Event is missing or invalid.');
    }
    let payload: unknown;
    try {
      payload = JSON.parse(raw.toString('utf8'));
    } catch {
      throw validationFailed('The body is not valid JSON.');
    }
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
      throw validationFailed('The body must be a JSON object.');
    }

    const result = await service.handle({ deliveryId, event, payload, payloadDigest: sha256Hex(raw) });
    if (result.status === 'processed' || result.status === 'failed') {
      res.status(202).json({ status: 'accepted' });
    } else {
      res.status(200).json({ status: result.status });
    }
  };
}
