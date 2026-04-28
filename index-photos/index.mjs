import { S3Client, HeadObjectCommand } from "@aws-sdk/client-s3";
import { RekognitionClient, DetectLabelsCommand } from "@aws-sdk/client-rekognition";
import https from "https";
import crypto from "crypto";

const OPENSEARCH_ENDPOINT = "search-photos-tu7b35u5tzwfsj2g7r7csbgtu4.us-east-2.es.amazonaws.com"; // no https://
const REGION = "us-east-2";
const INDEX_NAME = "photos";

const s3 = new S3Client({ region: REGION });
const rekognition = new RekognitionClient({ region: REGION });

function signRequest(method, path, body) {
    const accessKey = process.env.AWS_ACCESS_KEY_ID;
    const secretKey = process.env.AWS_SECRET_ACCESS_KEY;
    const sessionToken = process.env.AWS_SESSION_TOKEN;

    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "").slice(0, 15) + "Z";
    const dateStamp = amzDate.slice(0, 8);
    const service = "es";

    const payloadHash = crypto.createHash("sha256").update(body).digest("hex");

    const canonicalHeaders =
        `content-type:application/json\n` +
        `host:${OPENSEARCH_ENDPOINT}\n` +
        `x-amz-date:${amzDate}\n` +
        (sessionToken ? `x-amz-security-token:${sessionToken}\n` : "");

    const signedHeaders =
        "content-type;host;x-amz-date" +
        (sessionToken ? ";x-amz-security-token" : "");

    const canonicalRequest = [
        method,
        path,
        "",
        canonicalHeaders,
        signedHeaders,
        payloadHash,
    ].join("\n");

    const credentialScope = `${dateStamp}/${REGION}/${service}/aws4_request`;
    const stringToSign = [
        "AWS4-HMAC-SHA256",
        amzDate,
        credentialScope,
        crypto.createHash("sha256").update(canonicalRequest).digest("hex"),
    ].join("\n");

    const hmac = (key, data) =>
        crypto.createHmac("sha256", key).update(data).digest();

    const signingKey = hmac(
        hmac(
            hmac(
                hmac(`AWS4${secretKey}`, dateStamp),
                REGION
            ),
            service
        ),
        "aws4_request"
    );

    const signature = crypto
        .createHmac("sha256", signingKey)
        .update(stringToSign)
        .digest("hex");

    const authHeader =
        `AWS4-HMAC-SHA256 Credential=${accessKey}/${credentialScope}, ` +
        `SignedHeaders=${signedHeaders}, Signature=${signature}`;

    const headers = {
        "Content-Type": "application/json",
        "x-amz-date": amzDate,
        Authorization: authHeader,
    };

    if (sessionToken) headers["x-amz-security-token"] = sessionToken;

    return headers;
}

function indexDocument(document, key) {
    return new Promise((resolve, reject) => {
        const body = JSON.stringify(document);
        const path = `/${INDEX_NAME}/_doc/${encodeURIComponent(key)}`;
        const headers = signRequest("PUT", path, body);

        const req = https.request(
            {
                hostname: OPENSEARCH_ENDPOINT,
                path: path,
                method: "PUT",
                headers: {
                    ...headers,
                    "Content-Length": Buffer.byteLength(body),
                },
            },
            (res) => {
                let data = "";
                res.on("data", (chunk) => (data += chunk));
                res.on("end", () => {
                    console.log("OpenSearch response:", data);
                    resolve(JSON.parse(data));
                });
            }
        );

        req.on("error", reject);
        req.write(body);
        req.end();
    });
}

export const handler = async (event) => {
    try {
        const record = event.Records[0];
        const bucket = record.s3.bucket.name;
        const key = decodeURIComponent(record.s3.object.key.replace(/\+/g, " "));

        console.log("Raw key from event:", record.s3.object.key);
        console.log("Decoded key:", key);
        console.log("Bucket:", bucket);
        console.log("Region:", REGION);

        const rekogResponse = await rekognition.send(
            new DetectLabelsCommand({
                Image: { S3Object: { Bucket: bucket, Name: key } },
                MaxLabels: 10,
                MinConfidence: 70,
            })
        );
        const detectedLabels = rekogResponse.Labels.map((l) => l.Name.toLowerCase());
        console.log("Rekognition labels:", detectedLabels);

        const headResponse = await s3.send(
            new HeadObjectCommand({ Bucket: bucket, Key: key })
        );
        const metadata = headResponse.Metadata || {};
        const customLabelsRaw = metadata["customlabels"] || "";
        const customLabels = customLabelsRaw
            ? customLabelsRaw.split(",").map((l) => l.trim().toLowerCase())
            : [];
        console.log("Custom labels:", customLabels);

        const allLabels = [...detectedLabels, ...customLabels];

        const document = {
            objectKey: key,
            bucket: bucket,
            createdTimestamp: new Date().toISOString().slice(0, 19),
            labels: allLabels,
        };
        console.log("Document to index:", JSON.stringify(document));

        await indexDocument(document, key);

        return { statusCode: 200, body: "Indexed successfully" };

    } catch (err) {
        console.error("Error:", err);
        throw err;
    }
};