"""Starts an Xcode Cloud build, or lists the workflows, through the App Store Connect API. Run by .github/workflows/xcode-cloud.yml.

  python xcode_cloud.py list                         # every Xcode Cloud product and workflow, with the workflow ids
  python xcode_cloud.py start --branch main          # starts XCODE_CLOUD_WORKFLOW_ID on that branch

Needs, from the environment (GitHub secrets): ASC_KEY_ID, ASC_ISSUER_ID, ASC_PRIVATE_KEY (the .p8 file's text) and, to start,
XCODE_CLOUD_WORKFLOW_ID. Each run signs its own token (they last at most 20 minutes), so nothing long-lived but the key is stored.
"""
import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

import jwt  # PyJWT, with cryptography for ES256

API = "https://api.appstoreconnect.apple.com"


def token(key_id: str, issuer_id: str, private_key: str, now: float | None = None) -> str:
    """An App Store Connect API token: ES256, signed with the key, valid for 10 minutes."""
    t = int(now if now is not None else time.time())
    return jwt.encode({"iss": issuer_id, "iat": t, "exp": t + 600, "aud": "appstoreconnect-v1"}, private_key,
                      algorithm="ES256", headers={"kid": key_id, "typ": "JWT"})


class Api:
    def __init__(self, bearer: str):
        self.bearer = bearer

    def call(self, method: str, path: str, body: dict | None = None) -> dict:
        req = urllib.request.Request(API + path, method=method, data=json.dumps(body).encode() if body is not None else None,
                                     headers={"Authorization": f"Bearer {self.bearer}", "Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                return json.loads(r.read() or b"{}")
        except urllib.error.HTTPError as e:
            detail = e.read().decode(errors="replace")
            hint = {401: " (the key id, issuer id or key text is wrong, or the key was revoked)",
                    403: " (the key's role does not allow this; an Admin or App Manager key does)",
                    404: " (no such workflow or branch for this key's team)"}.get(e.code, "")
            sys.exit(f"App Store Connect said {e.code}{hint}: {method} {path}\n{detail}")

    def pages(self, path: str):
        """Every item of a list, following the next links."""
        while path:
            r = self.call("GET", path)
            yield from r.get("data", [])
            nxt = r.get("links", {}).get("next")
            path = nxt[len(API):] if nxt and nxt.startswith(API) else None


def list_workflows(api: Api) -> None:
    for product in api.pages("/v1/ciProducts?limit=200"):
        name = product["attributes"].get("name", "?")
        print(f"{name} (product {product['id']})")
        for wf in api.pages(f"/v1/ciProducts/{product['id']}/workflows?limit=200"):
            a = wf["attributes"]
            print(f"  workflow {wf['id']}: {a.get('name', '?')}{'' if a.get('isEnabled', True) else ' (disabled)'}")


def git_reference(api: Api, workflow_id: str, branch: str) -> str:
    """The id of the branch in the workflow's repository, as Xcode Cloud knows it."""
    repo = api.call("GET", f"/v1/ciWorkflows/{workflow_id}/repository")["data"]
    wanted = {branch, f"refs/heads/{branch}"}
    names = []
    for ref in api.pages(f"/v1/scmRepositories/{repo['id']}/gitReferences?limit=200"):
        a = ref["attributes"]
        names.append(a.get("name"))
        if a.get("name") in wanted or a.get("canonicalName") in wanted:
            if a.get("isDeleted"):
                continue
            return ref["id"]
    sys.exit(f"Xcode Cloud does not know a branch called {branch!r} in that repository (it knows: {', '.join(n for n in names if n)}).")


def start(api: Api, workflow_id: str, branch: str) -> dict:
    ref = git_reference(api, workflow_id, branch)
    body = {"data": {"type": "ciBuildRuns", "attributes": {}, "relationships": {
        "workflow": {"data": {"type": "ciWorkflows", "id": workflow_id}},
        "sourceBranchOrTag": {"data": {"type": "scmGitReferences", "id": ref}},
    }}}
    run = api.call("POST", "/v1/ciBuildRuns", body)["data"]
    a = run.get("attributes", {})
    print(f"Started Xcode Cloud build {a.get('number', '?')} (run {run['id']}) on {branch}: {a.get('executionProgress', '')}")
    return run


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("action", choices=["list", "start"])
    ap.add_argument("--branch", default="main")
    args = ap.parse_args()
    missing = [k for k in ("ASC_KEY_ID", "ASC_ISSUER_ID", "ASC_PRIVATE_KEY") if not os.environ.get(k)]
    if args.action == "start" and not os.environ.get("XCODE_CLOUD_WORKFLOW_ID"):
        missing.append("XCODE_CLOUD_WORKFLOW_ID (run this with 'list' to find it)")
    if missing:
        sys.exit("Missing GitHub secrets: " + ", ".join(missing))
    api = Api(token(os.environ["ASC_KEY_ID"], os.environ["ASC_ISSUER_ID"], os.environ["ASC_PRIVATE_KEY"]))
    if args.action == "list":
        list_workflows(api)
    else:
        start(api, os.environ["XCODE_CLOUD_WORKFLOW_ID"], args.branch)


if __name__ == "__main__":
    main()
