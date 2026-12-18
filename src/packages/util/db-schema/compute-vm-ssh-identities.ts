/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { Table } from "./types";

// Server-only: never exposed through user queries or the compute VM APIs.
Table({
  name: "compute_vm_ssh_identities",
  rules: {
    primary_key: "vm_id",
  },
  fields: {
    vm_id: {
      type: "uuid",
      desc: "The managed compute VM (compute_vms.id) this identity reaches.",
    },
    public_key: {
      type: "string",
      desc: "OpenSSH public key installed on the VM for the compute worker.",
    },
    private_key_encrypted: {
      type: "string",
      desc: "The private key, encrypted with the site master keyring (AAD compute-vm-ssh-identity:<vm_id>).",
    },
    created_at: { type: "timestamp" },
  },
});
