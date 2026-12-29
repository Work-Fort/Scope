// SPDX-License-Identifier: Apache-2.0

// Command age-decrypt decrypts a base64-encoded age file with an X25519 key,
// the way the receiver of a provider sign-in does. The test
// `provider_signin::tests::a_go_program_can_decrypt_the_delivery` runs it.
//
// Usage: age-decrypt <identity> < sealed.b64 > plain
package main

import (
	"encoding/base64"
	"io"
	"log"
	"os"

	"filippo.io/age"
)

func main() {
	identity, err := age.ParseX25519Identity(os.Args[1])
	if err != nil {
		log.Fatal(err)
	}
	plain, err := age.Decrypt(base64.NewDecoder(base64.StdEncoding, os.Stdin), identity)
	if err != nil {
		log.Fatal(err)
	}
	if _, err := io.Copy(os.Stdout, plain); err != nil {
		log.Fatal(err)
	}
}
