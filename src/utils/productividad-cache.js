class ProductividadCache {
  constructor() {
    this.entradas = new Map();
    this.bytes = 0;
  }

  eliminar(clave) {
    const entrada = this.entradas.get(clave);
    if (entrada) this.bytes -= entrada.bytes;
    this.entradas.delete(clave);
  }

  consultar(clave) {
    const entrada = this.entradas.get(clave);
    if (!entrada?.json) return null;
    if (entrada.vence <= Date.now()) {
      this.eliminar(clave);
      return null;
    }
    return entrada.json;
  }

  iniciar(clave) {
    this.eliminar(clave);
    for (const [otraClave, entrada] of this.entradas) {
      if (entrada.json && entrada.vence <= Date.now()) this.eliminar(otraClave);
    }
    while (this.entradas.size >= 8) this.eliminar(this.entradas.keys().next().value);
    const entrada = { json: null, bytes: 0, vence: 0 };
    this.entradas.set(clave, entrada);
    return entrada;
  }

  guardar(clave, entrada, json) {
    if (this.entradas.get(clave) !== entrada) return;
    const bytes = Buffer.byteLength(json, 'utf8');
    const limite = 8 * 1024 * 1024;
    if (bytes > limite) {
      this.eliminar(clave);
      return;
    }
    for (const otraClave of this.entradas.keys()) {
      if (this.bytes + bytes <= limite) break;
      if (otraClave !== clave) this.eliminar(otraClave);
    }
    entrada.json = json;
    entrada.bytes = bytes;
    entrada.vence = Date.now() + 30000;
    this.bytes += bytes;
  }

  descartar(clave, entrada) {
    if (this.entradas.get(clave) === entrada && !entrada.json) this.eliminar(clave);
  }
}

module.exports = { ProductividadCache };
