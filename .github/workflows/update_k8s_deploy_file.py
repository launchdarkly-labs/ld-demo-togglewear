"""Fills the placeholders in deploy_files/deploy.yaml for one environment.

Reads NAMESPACE and IMAGE from the environment, as the workflows set them,
and rewrites the file in place. Plain string replacement in Python: nothing
here goes through a shell, so a value can only ever be text in the manifest.
The workflows check NAMESPACE against ^[a-z0-9-]+$ before this runs
(authorize.yaml), and this checks again, since the file it writes is applied
to the cluster.
"""

import os
import re
import sys

from public_stores import public_host

DEPLOY_FILE = "./.github/workflows/deploy_files/deploy.yaml"
ROOT_DOMAIN = "launchdarklydemos.com"
NAMESPACE_PATTERN = re.compile(r"^[a-z0-9-]{1,50}$")
# Registry host, repository and tag: nothing else belongs in an image name.
IMAGE_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._/-]*:[A-Za-z0-9._-]{1,128}$")


def main():
    namespace = os.getenv("NAMESPACE", "")
    image = os.getenv("IMAGE", "")
    if not NAMESPACE_PATTERN.match(namespace):
        sys.exit(f"NAMESPACE {namespace!r} is not a plain lowercase name")
    if not IMAGE_PATTERN.match(image):
        sys.exit(f"IMAGE {image!r} is not a registry/repository:tag")

    replacements = {
        "placeholder1": namespace,                       # service name
        "placeholder2": f"{namespace}.{ROOT_DOMAIN}",    # host
        "placeholder3": namespace,                       # service the ingress points at
        "placeholder4": image,                           # container image
        "placeholder-tls-secret": f"{namespace}-tls-secret",
        "placeholder-project": namespace,                # LD_PROJECT_KEY, same as the namespace
    }

    with open(DEPLOY_FILE, encoding="utf-8") as f:
        text = f.read()
    for placeholder, value in replacements.items():
        text = text.replace(placeholder, value)
    public = public_host(namespace)
    if public:
        text = add_public_address(text, f"{namespace}.{ROOT_DOMAIN}", public, namespace)
    with open(DEPLOY_FILE, "w", encoding="utf-8") as f:
        f.write(text)


def replace_once(text, old, new):
    if text.count(old) != 1:
        sys.exit(f"deploy.yaml changed shape: expected one {old.strip()!r}")
    return text.replace(old, new)


def add_public_address(text, host, public, namespace):
    text = replace_once(
        text,
        f"        - {host}\n",
        f"        - {host}\n        - {public}\n",
    )
    rule = text[text.index(f"    - host: {host}\n"):]
    text = text.rstrip("\n") + "\n" + rule.replace(f"host: {host}", f"host: {public}").rstrip("\n") + "\n"
    return replace_once(
        text,
        f"              value: {namespace}\n            - name: AWS_REGION\n",
        f"              value: {namespace}\n            - name: PUBLIC_MODE\n"
        f"              value: \"true\"\n            - name: AWS_REGION\n",
    )


if __name__ == "__main__":
    main()
