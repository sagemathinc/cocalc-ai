/*
 *  This file is part of CoCalc: Copyright © 2020 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

export interface DiskAlert {
  type: "disk";
}

// entire container
export interface MemoryAlert {
  type: "memory";
}

// CPU alerts for individual processes
export interface CPUProcAlert {
  type: "cpu-process";
  pids: string[]; // list of PIDs
}

// this is for the entire Container
export interface CPUCGAlert {
  type: "cpu-cgroup";
}

// a functional component of the project. add it to the list if it is currently defunct.
export type ComponentName = "BlobStore";
export interface Component {
  type: "component";
  names: ComponentName[];
}

// packages that every project should have, but that the image lacks and that
// couldn't be installed when the project started
export interface RuntimePackagesAlert {
  type: "runtime-packages";
  packages: RuntimePackage[];
}

export type RuntimePackage = "sudo" | "ca-certificates" | "libatomic";

export type Alert =
  | DiskAlert
  | MemoryAlert
  | CPUProcAlert
  | CPUCGAlert
  | Component
  | RuntimePackagesAlert;

export type AlertType = Alert["type"];

export interface ProjectStatus {
  version: number;
  // Identifies the project daemon process that produced this status. A change
  // means container-backed sessions from the previous runtime are gone.
  runtime_id?: string;
  alerts: Alert[];
  usage: {
    disk_mb?: number;
    mem_pct?: number; // 0-100%
    mem_tot?: number; // in MB
    cpu_pct?: number;
    cpu_tot?: number; // in seconds
    mem_rss?: number; // mb
  };
}

export function getAlertName(type: string): string {
  switch (type) {
    case "disk":
      return "Disk";
    case "memory":
      return "Memory";
    case "cpu-process":
    case "cpu-cgroup":
      return "CPU";
    case "component":
      return "Component";
    case "runtime-packages":
      return "Image";
  }
  return "Unknown";
}
