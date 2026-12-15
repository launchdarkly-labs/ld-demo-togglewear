import sys

PUBLIC_STORES = {
    "main-togglewear": "togglewear.launchdarklydemos.com",
}


def public_host(namespace):
    return PUBLIC_STORES.get(namespace, "")


if __name__ == "__main__":
    print(public_host(sys.argv[1] if len(sys.argv) > 1 else ""))
