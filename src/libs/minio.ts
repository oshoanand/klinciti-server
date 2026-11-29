import * as Minio from "minio";
import crypto from "crypto";
import dotenv from "dotenv";

dotenv.config();

// 1. Parse Endpoint securely from .env
const rawEndpoint = process.env.MINIO_ENDPOINT || "http://192.168.0.237:9000";
const parsedUrl = new URL(
  rawEndpoint.startsWith("http") ? rawEndpoint : `http://${rawEndpoint}`,
);

// Helper to determine the port safely
const getPort = () => {
  if (parsedUrl.port) return parseInt(parsedUrl.port, 10);
  if (parsedUrl.protocol === "https:") return 443;
  if (parsedUrl.protocol === "http:") return 80;
  return 9000;
};

// 2. Initialize the Native MinIO Client
export const minioClient = new Minio.Client({
  endPoint: parsedUrl.hostname,
  port: getPort(),
  useSSL:
    process.env.MINIO_USE_SSL === "true" || parsedUrl.protocol === "https:",
  accessKey: process.env.MINIO_ACCESS_KEY || "minioadmin",
  secretKey: process.env.MINIO_SECRET_KEY || "minioadmin",
});

export const MINIO_BUCKET_NAME = process.env.MINIO_BUCKET_NAME || "klinciti";

// Construct the public URL correctly based on the parsed endpoint
const portSuffix = parsedUrl.port ? `:${parsedUrl.port}` : "";
export const MINIO_PUBLIC_URL =
  process.env.MINIO_PUBLIC_URL ||
  `${parsedUrl.protocol}//${parsedUrl.hostname}${portSuffix}/${MINIO_BUCKET_NAME}`;

const ALLOWED_MIME_TYPES: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".pdf": "application/pdf",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".mp4": "video/mp4",
  ".heic": "image/heic",
  ".avif": "image/avif",
};

// Allowed root folders and KYC subfolders
const ALLOWED_FOLDERS: string[] = [
  "profileImage",
  "avatars",
  "backgroundImage",
  "jobs",
  "disputes",
  "documents",
  "supports",
  "others",
  "chats",
  "kyc",
  "kyc/id_front",
  "kyc/id_back",
  "kyc/selfie",
  "kyc/drivers_license",
];

const JOB_COMPLETION_FOLDER_REGEX = /^jobs\/([a-zA-Z0-9_-]+)\/completion$/;

/**
 * Validates and normalizes the target upload folder.
 * Allows exact matches from ALLOWED_FOLDERS, safe `kyc/<subfolder>` paths,
 * and `jobs/<entityId>/completion` for job completion proof uploads.
 */
const normalizeAndValidateFolder = (rawFolder: string): string => {
  const cleaned = rawFolder
    .trim()
    .replace(/^\/+|\/+$/g, "")
    .replace(/\/+/g, "/");

  const isExactAllowed = ALLOWED_FOLDERS.includes(cleaned);
  const isKycSubfolder = /^kyc\/[a-zA-Z0-9_-]+$/.test(cleaned);
  const isJobCompletionSubfolder = JOB_COMPLETION_FOLDER_REGEX.test(cleaned);

  if (!isExactAllowed && !isKycSubfolder && !isJobCompletionSubfolder) {
    throw new Error(
      `Invalid upload folder destination "${rawFolder}". Must be one of: ${ALLOWED_FOLDERS.join(", ")}, or jobs/<entityId>/completion`,
    );
  }

  return cleaned;
};

export interface PresignedUrlResponse {
  presignedUrl: string;
  publicUrl: string;
  mimeType: string;
}

/**
 * Securely generates a Presigned PUT URL.
 * Forces resource isolation by structuring the cloud path using the authenticated userId and their role.
 *
 * @param userId The ID of the user uploading the file (Number or String)
 * @param fileName The original file name to extract the extension
 * @param folderName The target directory (e.g. "kyc/id_front", "profileImage", "jobs")
 * @param userRole Role of the user to determine base path
 * @param entityId Optional ID for nested resources (e.g., the specific jobId)
 */
export const generatePresignedUrl = async (
  userId: string,
  fileName: string,
  folderName: string,
  userRole: string = "CUSTOMER",
  entityId?: string,
): Promise<PresignedUrlResponse> => {
  // 1. Security Validation: Ensure destination directory is trusted
  const cleanFolder = normalizeAndValidateFolder(folderName);

  // 2. Extract extension safely
  const parts = fileName.trim().split(".");
  const ext =
    parts.length > 1 ? `.${parts[parts.length - 1].toLowerCase()}` : "";

  const mimeType = ALLOWED_MIME_TYPES[ext];
  if (!mimeType) {
    throw new Error(
      `Unsupported file type: ${ext || "none"}. Allowed extensions are: ${Object.keys(ALLOWED_MIME_TYPES).join(", ")}`,
    );
  }

  const uniqueId = crypto.randomUUID();

  // 3. Dynamically determine the root folder based on user role
  let basePath = "customers";
  if (userRole === "WORKER") {
    basePath = "workers";
  } else if (userRole === "ADMINISTRATOR" || userRole === "SUPPORT") {
    basePath = "staff";
  } else if (userRole === "CUSTOMER") {
    basePath = "customers";
  } else {
    basePath = "users";
  }
  // 4. Structure the object key cleanly (no double slashes)
  let objectKey = "";
  if (JOB_COMPLETION_FOLDER_REGEX.test(cleanFolder)) {
    objectKey = `${basePath}/${userId}/${cleanFolder}/${uniqueId}${ext}`;
  } else if (
    (cleanFolder === "jobs" || cleanFolder === "disputes") &&
    entityId &&
    entityId.trim().length > 0
  ) {
    objectKey = `${basePath}/${userId}/${cleanFolder}/${entityId.trim()}/${uniqueId}${ext}`;
  } else {
    objectKey = `${basePath}/${userId}/${cleanFolder}/${uniqueId}${ext}`;
  }

  // 5. URL Lifecycle: Authorized for 15 minutes (900 seconds)
  const expirySeconds = 900;

  const presignedUrl = await minioClient.presignedPutObject(
    MINIO_BUCKET_NAME,
    objectKey,
    expirySeconds,
  );

  return {
    presignedUrl,
    publicUrl: `${MINIO_PUBLIC_URL}/${objectKey}`,
    mimeType,
  };
};

/**
 * Auto-Initialize Bucket & Public Policies
 */
export const initializeMinio = async (): Promise<void> => {
  try {
    const exists = await minioClient.bucketExists(MINIO_BUCKET_NAME);

    if (!exists) {
      await minioClient.makeBucket(MINIO_BUCKET_NAME, "us-east-1");

      const publicPolicy = {
        Version: "2012-10-17",
        Statement: [
          {
            Action: ["s3:GetObject"],
            Effect: "Allow",
            Principal: { AWS: ["*"] },
            Resource: [`arn:aws:s3:::${MINIO_BUCKET_NAME}/*`],
          },
        ],
      };

      await minioClient.setBucketPolicy(
        MINIO_BUCKET_NAME,
        JSON.stringify(publicPolicy),
      );
      console.log(
        `✅ MinIO: Created bucket '${MINIO_BUCKET_NAME}' and set to Public Read.`,
      );
    } else {
      console.log(
        `✅ MinIO: Connected to existing bucket '${MINIO_BUCKET_NAME}'.`,
      );
    }
  } catch (error: any) {
    console.error("❌ MinIO Initialization Error:", error.message);
  }
};

/**
 * Parses a public MinIO URL and deletes the physical object from the bucket.
 */
export const deleteFileFromMinio = async (
  fileUrl: string | undefined | null,
): Promise<void> => {
  if (!fileUrl) return;

  try {
    const urlParts = fileUrl.split(`${MINIO_BUCKET_NAME}/`);

    if (urlParts.length > 1) {
      const objectName = urlParts[1];
      await minioClient.removeObject(MINIO_BUCKET_NAME, objectName);
      console.log(`🗑️ Deleted physical file from MinIO: ${objectName}`);
    }
  } catch (error: any) {
    console.error("❌ MinIO deletion error:", error.message);
  }
};
