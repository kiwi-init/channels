#include <CoreFoundation/CoreFoundation.h>
#include <Security/Security.h>
#include <stdio.h>
#include <string.h>

static CFMutableDictionaryRef item(const char *service, const char *account) {
  CFMutableDictionaryRef q = CFDictionaryCreateMutable(kCFAllocatorDefault, 0, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
  CFStringRef s = CFStringCreateWithCString(kCFAllocatorDefault, service, kCFStringEncodingUTF8);
  CFStringRef a = CFStringCreateWithCString(kCFAllocatorDefault, account, kCFStringEncodingUTF8);
  CFDictionarySetValue(q, kSecClass, kSecClassGenericPassword);
  CFDictionarySetValue(q, kSecAttrService, s);
  CFDictionarySetValue(q, kSecAttrAccount, a);
  CFRelease(s);
  CFRelease(a);
  return q;
}

int main(int argc, char **argv) {
  if (argc < 4) {
    fprintf(stderr, "usage: kiwi-keychain-probe write|read|delete SERVICE ACCOUNT [VALUE]\n");
    return 2;
  }
  const char *mode = argv[1];
  CFMutableDictionaryRef q = item(argv[2], argv[3]);
  OSStatus status;
  if (strcmp(mode, "write") == 0 && argc > 4) {
    CFDataRef data = CFDataCreate(kCFAllocatorDefault, (const UInt8 *)argv[4], (CFIndex)strlen(argv[4]));
    CFDictionarySetValue(q, kSecValueData, data);
    CFDictionarySetValue(q, kSecAttrLabel, CFSTR("Channels keychain probe"));
    status = SecItemAdd(q, NULL);
    CFRelease(data);
    printf(status == errSecSuccess ? "ok\n" : "status %d\n", (int)status);
  } else if (strcmp(mode, "read") == 0) {
    CFDictionarySetValue(q, kSecReturnData, kCFBooleanTrue);
    CFDictionarySetValue(q, kSecMatchLimit, kSecMatchLimitOne);
    CFDictionarySetValue(q, kSecUseAuthenticationUI, kSecUseAuthenticationUIFail);
    CFTypeRef out = NULL;
    status = SecItemCopyMatching(q, &out);
    if (status == errSecSuccess && out && CFGetTypeID(out) == CFDataGetTypeID())
      printf("ok %.*s\n", (int)CFDataGetLength(out), (const char *)CFDataGetBytePtr(out));
    else
      printf("status %d\n", (int)status);
    if (out) CFRelease(out);
  } else if (strcmp(mode, "delete") == 0) {
    status = SecItemDelete(q);
    printf(status == errSecSuccess || status == errSecItemNotFound ? "ok\n" : "status %d\n", (int)status);
  } else {
    fprintf(stderr, "unknown mode %s\n", mode);
    CFRelease(q);
    return 2;
  }
  CFRelease(q);
  return 0;
}
