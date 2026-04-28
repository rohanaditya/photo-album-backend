import https from "https";
import crypto from "crypto";
import { LexRuntimeV2Client, RecognizeTextCommand } from "@aws-sdk/client-lex-runtime-v2";

const BOT_ID = "SKNESTIR9Y";
const BOT_ALIAS_ID = "TSTALIASID";
const LEX_REGION = "us-east-1";
const OPENSEARCH_ENDPOINT = "search-photos-tu7b35u5tzwfsj2g7r7csbgtu4.us-east-2.es.amazonaws.com"; // no https://
const REGION = "us-east-2";

const INDEX_NAME = "photos";

const lex = new LexRuntimeV2Client({ region: LEX_REGION });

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

function searchOpenSearch(keywords) {
    return new Promise((resolve, reject) => {
        const query = {
            query: {
                bool: {
                    should: keywords.map((kw) => ({
                        match: { labels: kw }
                    }))
                }
            }
        };

        const body = JSON.stringify(query);
        const path = `/${INDEX_NAME}/_search`;
        const headers = signRequest("GET", path, body);

        const req = https.request(
            {
                hostname: OPENSEARCH_ENDPOINT,
                path: path,
                method: "GET",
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
        console.log("Incoming event:", JSON.stringify(event));

        const query = event.queryStringParameters?.q;
        if (!query) {
            return {
                statusCode: 400,
                headers: { "Access-Control-Allow-Origin": "*" },
                body: JSON.stringify({ message: "Missing query parameter q" })
            };
        }

        console.log("Search query:", query);

        const lexResponse = await lex.send(
            new RecognizeTextCommand({
                botId: BOT_ID,
                botAliasId: BOT_ALIAS_ID,
                localeId: "en_US",
                sessionId: "search-session-" + Date.now(),
                text: query,
            })
        );

        console.log("Lex response:", JSON.stringify(lexResponse));

        const slots = lexResponse.sessionState?.intent?.slots || {};
        const keywords = [];

        if (slots.firstKeyword?.value?.interpretedValue) {
            keywords.push(slots.firstKeyword.value.interpretedValue.toLowerCase());
        }
        if (slots.secondKeyword?.value?.interpretedValue) {
            keywords.push(slots.secondKeyword.value.interpretedValue.toLowerCase());
        }

        console.log("Extracted keywords:", keywords);

        if (keywords.length === 0) {
            return {
                statusCode: 200,
                headers: {
                    "Access-Control-Allow-Origin": "*",  // is this present?
                    "Access-Control-Allow-Headers": "Content-Type,X-Api-Key",
                    "Content-Type": "application/json"
                },
                body: JSON.stringify({ results: [] })
            };
        }

        const searchResponse = await searchOpenSearch(keywords);
        const hits = searchResponse.hits?.hits || [];
        const results = hits.map((hit) => ({
            objectKey: hit._source.objectKey,
            bucket: hit._source.bucket,
            labels: hit._source.labels,
            createdTimestamp: hit._source.createdTimestamp,
            url: `https://${hit._source.bucket}.s3.amazonaws.com/${hit._source.objectKey}`
        }));

        console.log("Results:", JSON.stringify(results));

        return {
            statusCode: 200,
            headers: { "Access-Control-Allow-Origin": "*" },
            body: JSON.stringify({ results })
        };

    } catch (err) {
        console.error("Error:", err);
        return {
            statusCode: 500,
            headers: { "Access-Control-Allow-Origin": "*" },
            body: JSON.stringify({ message: "Internal server error", error: err.message })
        };
    }
};