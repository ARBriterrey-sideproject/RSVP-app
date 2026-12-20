#!/usr/bin/env node
/**
 * Create, inspect or delete the Rekognition face collection behind "Find my
 * photos" (docs/Face_Search_Build.md, setup doc §2.7 and §7.4).
 *
 *   node scripts/rekognition-collection.mjs create
 *   node scripts/rekognition-collection.mjs describe
 *   node scripts/rekognition-collection.mjs delete --yes   # all face data, gone
 *
 * Credentials come from the standard AWS chain (AWS_PROFILE, or
 * AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY) — an admin identity, not the
 * function's least-privilege key. REKOGNITION_REGION and REKOGNITION_COLLECTION
 * default to what the functions use.
 *
 * Deleting the collection is the retention step: every face vector for the
 * wedding goes with it. Afterwards, clear `galleryFaces` and the photos'
 * `faceStatus` (the runbook has the commands) if search may be re-enabled.
 */

import {
  CreateCollectionCommand,
  DeleteCollectionCommand,
  DescribeCollectionCommand,
  RekognitionClient,
} from "@aws-sdk/client-rekognition";

const region = process.env.REKOGNITION_REGION ?? "ap-south-1";
const CollectionId = process.env.REKOGNITION_COLLECTION ?? "wedding-amrutashubham-2026";
const [command, flag] = process.argv.slice(2);
const client = new RekognitionClient({ region });

switch (command) {
  case "create": {
    const out = await client.send(new CreateCollectionCommand({ CollectionId }));
    console.log(`Created ${CollectionId} in ${region} (face model ${out.FaceModelVersion}).`);
    break;
  }
  case "describe": {
    const out = await client.send(new DescribeCollectionCommand({ CollectionId }));
    console.log(
      `${CollectionId} in ${region}: ${out.FaceCount} faces, model ${out.FaceModelVersion}, created ${out.CreationTimestamp?.toISOString()}.`
    );
    break;
  }
  case "delete": {
    if (flag !== "--yes") {
      console.error(`This deletes every face in ${CollectionId}. Re-run with --yes to do it.`);
      process.exit(1);
    }
    await client.send(new DeleteCollectionCommand({ CollectionId }));
    console.log(`Deleted ${CollectionId} in ${region}.`);
    break;
  }
  default:
    console.error("Usage: rekognition-collection.mjs create | describe | delete --yes");
    process.exit(1);
}
