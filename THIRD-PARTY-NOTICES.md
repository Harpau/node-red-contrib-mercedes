# Hinweise zu Software Dritter

## mbapi2020

Der Protokollablauf dieser Bibliothek (Anmeldung, REST-Aufrufe, WebSocket, Auswertung
der Fahrzeugdaten) ist aus [mbapi2020](https://github.com/ReneNulschDE/mbapi2020)
nach Node.js portiert. Das Protobuf-Schema in `proto/mercedes.json` ist aus den
dort enthaltenen Schema-Deskriptoren erzeugt. mbapi2020 steht unter der MIT-Lizenz:

```
MIT License

Copyright (c) 2026 Rene Nulsch

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
