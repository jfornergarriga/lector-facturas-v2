# Lector de Facturas

## Abrir en tu ordenador

- **Windows.** Abre la carpeta del proyecto y haz doble clic en `iniciar.cmd`.
- **macOS o Linux.** En una terminal abierta en la carpeta del proyecto, ejecuta `sh iniciar.command`.

Si falta Node.js o alguna dependencia, el iniciador te pedirá permiso antes de descargarla. Node.js se prepara en `.runtime/` dentro del proyecto. Cuando termine, el iniciador abrirá la web en tu navegador. También puedes abrir la URL que aparece en la terminal.

Pulsa **Configurar clave** e introduce una clave de la API de OpenAI con acceso a GPT‑6 Luna. Selecciona las facturas, pulsa **Analizar facturas** y descarga el ZIP de resultados. La primera descarga y el análisis necesitan conexión a Internet.

## ¿Qué he hecho para que vaya más rápido?

Para que el modelo gpt-6-luna extraiga los datos más rapido a JSON, el programa sigue estos pasos.

1. Filtra los archivos, mediante JavaScript, que sube el usuario por extensión. Lo que no sea alguna de estas extensiones, lo descarta: .jpg, .jpeg, .png, .webp, .pdf.
2. Luego discrima. Si es pdf, mediante el JavaScript, se convierte a Base64 y se le envia al modelo para que lo procese utilizando la librería SDK de OpenAI. Si es imagen, lo carga en un canvas oculto en memoria para, primero, reducir su tamaño a unos 800px y, segundo, convertirlo a JPG en escala de grises. Finalmente se lo envia al modelo para que lo procese.
3. Gpt-6-luna procesa los archivos en bloques de 5 a 10 archivos ya pre-procesados y con detail: low. De esta forma reduce el tiempo por factura.
4. Luego hace una serie de comprobaciones y validaciones para asegurarse que no se ha equivocado pasando ningún dato.
5. Si estas validaciones son correctas, la factura ha finalizado. Sin en alguna factura falla la validación, pasa al siguiente paso.
6. Hace una segunda pasada solamente por las facturas fallidas. Esta vez con detail: high y directamente sobre el archivo original (en caso de imagen), si no sobre el pdf en Base64. Si tras esta segunda pasada y las comprobaciones pertinentes sigue dando error, la factura se da por fallida y muestra un mensaje de porque ha salido fallida.
