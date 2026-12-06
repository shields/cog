// Copyright © 2026 Michael Shields
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

const redacted = "[redacted]";

export class Secret {
  readonly #value: string;

  constructor(value: string) {
    this.#value = value;
  }

  reveal(): string {
    return this.#value;
  }

  toString(): string {
    return redacted;
  }

  [Symbol.toPrimitive](): string {
    return redacted;
  }

  // Throws rather than redacts: a record saved as JSON without reveal()
  // would otherwise overwrite a stored token with the placeholder.
  toJSON(): never {
    throw new TypeError("a Secret is not serialized implicitly; call reveal()");
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return `Secret(${redacted})`;
  }
}
