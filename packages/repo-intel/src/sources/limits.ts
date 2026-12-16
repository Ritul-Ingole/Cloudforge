/** Source and analysis limits (REPO_INTELLIGENCE section 3). Exceeding one gives REPO_TOO_LARGE. */
export const LIMITS: {
  archiveBytes: 52_428_800;
  extractedBytes: 104_857_600;
  files: 5000;
  fileBytes: 5_242_880;
  analysisFileBytes: 262_144;
  analysisTotalBytes: 2_097_152;
  dockerfileSearchDepth: 4;
} = {
  archiveBytes: 52_428_800,
  extractedBytes: 104_857_600,
  files: 5000,
  fileBytes: 5_242_880,
  analysisFileBytes: 262_144,
  analysisTotalBytes: 2_097_152,
  dockerfileSearchDepth: 4,
};

/** Dockerfiles are read for their first lines only. */
export const DOCKERFILE_MAX_LINES = 200;
