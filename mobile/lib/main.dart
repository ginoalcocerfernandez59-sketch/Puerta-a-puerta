import 'dart:async';
import 'dart:convert';
import 'package:flutter/material.dart';
import 'package:flutter_map/flutter_map.dart';
import 'package:latlong2/latlong.dart';
import 'package:geolocator/geolocator.dart';
import 'package:http/http.dart' as http;

const apiBase = 'https://puerta-a-puerta-nsev.onrender.com';
const riberalta = LatLng(-11.0064, -66.0631);

void main() => runApp(const PuertaApp());

class PuertaApp extends StatelessWidget {
  const PuertaApp({super.key});
  @override
  Widget build(BuildContext context) => MaterialApp(
    title: 'Puerta a Puerta Delivery',
    debugShowCheckedModeBanner: false,
    theme: ThemeData(colorScheme: ColorScheme.fromSeed(seedColor: const Color(0xff16834a)), useMaterial3: true),
    home: const HomePage(),
  );
}

class HomePage extends StatefulWidget {
  const HomePage({super.key});
  @override
  State<HomePage> createState() => _HomePageState();
}

class _HomePageState extends State<HomePage> {
  int tab = 0;
  final name = TextEditingController(), phone = TextEditingController(), pickupText = TextEditingController(), destinationText = TextEditingController();
  final driverName = TextEditingController(), driverKey = TextEditingController();
  LatLng? pickup, destination, driverPosition, customerDriverPosition;
  List<LatLng> roadRoute = [];
  bool routeLoading = false;
  String choosing = 'pickup', note = '';
  List<dynamic> orders = [];
  int? activeOrderId;
  StreamSubscription<Position>? gps;
  Timer? polling;
  bool busy = false;

  Future<dynamic> api(String path, {String method='GET', Map<String,String>? headers, Map<String,dynamic>? body}) async {
    final response = await (method == 'GET'
      ? http.get(Uri.parse('$apiBase$path'), headers: headers)
      : method == 'PATCH'
        ? http.patch(Uri.parse('$apiBase$path'), headers: {'Content-Type':'application/json', ...?headers}, body: jsonEncode(body ?? {}))
        : http.post(Uri.parse('$apiBase$path'), headers: {'Content-Type':'application/json', ...?headers}, body: jsonEncode(body ?? {})));
    final data = response.body.isEmpty ? null : jsonDecode(response.body);
    if (response.statusCode < 200 || response.statusCode >= 300) throw Exception(data is Map ? data['error'] ?? 'Error del servidor' : 'Error del servidor');
    return data;
  }

  String pointText(LatLng? p, String fallback) => p == null ? fallback : 'Mapa: ${p.latitude.toStringAsFixed(6)},${p.longitude.toStringAsFixed(6)}';

  Future<void> calculateRoadRoute() async {
    if (pickup == null || destination == null) { if (mounted) setState(() => roadRoute = []); return; }
    setState(() => routeLoading = true);
    try {
      final a = pickup!, b = destination!;
      final uri = Uri.parse('https://router.project-osrm.org/route/v1/driving/${a.longitude},${a.latitude};${b.longitude},${b.latitude}?overview=full&geometries=geojson');
      final response = await http.get(uri).timeout(const Duration(seconds: 15));
      if (response.statusCode != 200) throw Exception('No se pudo calcular la ruta vial');
      final data = jsonDecode(response.body) as Map<String, dynamic>;
      final routes = data['routes'] as List<dynamic>? ?? [];
      if (routes.isEmpty) throw Exception('No hay ruta vial disponible entre esos puntos');
      final coords = (routes.first['geometry']['coordinates'] as List<dynamic>);
      final points = coords.map((v) => LatLng((v[1] as num).toDouble(), (v[0] as num).toDouble())).toList();
      if (mounted) setState(() => roadRoute = points);
    } catch (_) {
      if (mounted) setState(() => roadRoute = [pickup!, destination!]);
    } finally { if (mounted) setState(() => routeLoading = false); }
  }

  Future<void> requestDelivery() async {
    if (name.text.trim().isEmpty || phone.text.trim().isEmpty || pickup == null || destination == null) {
      setState(() => note = 'Completa tu nombre, teléfono y marca los dos puntos en el mapa.');
      return;
    }
    setState(() { busy = true; note = ''; });
    try {
      final result = await api('/api/orders', method:'POST', body:{
        'service':'Delivery','city':'Riberalta','customer':name.text.trim(),'phone':phone.text.trim(),
        'pickup':pointText(pickup, pickupText.text),'destination':pointText(destination, destinationText.text),'details':'Ubicaciones seleccionadas en el mapa.'
      });
      setState(() { activeOrderId = int.tryParse('${result['id']}'); note = 'Pedido #${result['id']} enviado. Esperando repartidor.'; });
      startCustomerPolling();
    } catch(e) { setState(() => note = e.toString().replaceFirst('Exception: ','')); }
    finally { if(mounted) setState(() => busy = false); }
  }

  void startCustomerPolling() {
    polling?.cancel();
    polling = Timer.periodic(const Duration(seconds:5), (_) => loadCustomerLocation());
  }

  Future<void> loadCustomerLocation() async {
    if(activeOrderId == null || phone.text.trim().isEmpty) return;
    try {
      final loc = await api('/api/orders/$activeOrderId/location', headers:{'x-customer-phone':phone.text.trim()});
      if(loc is Map && mounted) setState(() => customerDriverPosition = LatLng((loc['latitude'] as num).toDouble(), (loc['longitude'] as num).toDouble()));
    } catch (_) {}
  }

  Future<void> loadDriverOrders() async {
    if(driverName.text.trim().isEmpty || driverKey.text.isEmpty) { setState(() => note='Ingresa tu nombre y la clave entregada por administración.'); return; }
    try {
      final data = await api('/api/orders?status=Pendiente&city=Riberalta&service=Delivery', headers:{'x-driver-key':driverKey.text,'x-driver-name':driverName.text.trim()});
      setState(() { orders = data as List<dynamic>; note = orders.isEmpty ? 'No hay pedidos disponibles.' : ''; });
      final assigned = orders.where((o)=>o['driver']==driverName.text.trim() && ['Aceptado','Conductor llegó'].contains(o['status'])).toList();
      if(assigned.isNotEmpty) startGps(int.parse('${assigned.first['id']}'));
    } catch(e) { setState(() => note=e.toString().replaceFirst('Exception: ','')); }
  }

  Future<void> accept(dynamic order) async {
    try {
      await api('/api/orders/${order['id']}/accept', method:'POST', headers:{'x-driver-key':driverKey.text}, body:{'driver':driverName.text.trim(),'service':'Delivery','city':'Riberalta'});
      setState(() => note='Pedido aceptado. Activa el GPS para compartir tu ubicación.');
      await loadDriverOrders();
      startGps(int.parse('${order['id']}'));
    } catch(e) { setState(() => note=e.toString().replaceFirst('Exception: ','')); }
  }

  Future<void> startGps(int id) async {
    if(gps != null) return;
    var permission = await Geolocator.checkPermission();
    if(permission == LocationPermission.denied) permission = await Geolocator.requestPermission();
    if(permission == LocationPermission.denied || permission == LocationPermission.deniedForever) {
      setState(() => note='Permite la ubicación del teléfono para compartir el GPS.');
      return;
    }
    gps = Geolocator.getPositionStream(locationSettings: const LocationSettings(accuracy:LocationAccuracy.high,distanceFilter:5)).listen((p) async {
      final point = LatLng(p.latitude,p.longitude);
      if(mounted) setState(()=>driverPosition=point);
      try { await api('/api/orders/$id/location', method:'POST', headers:{'x-driver-key':driverKey.text,'x-driver-name':driverName.text.trim()}, body:{'latitude':p.latitude,'longitude':p.longitude,'accuracy':p.accuracy}); } catch(_) {}
    });
  }

  Future<void> finishGps() async { await gps?.cancel(); gps=null; }

  Widget mapPicker() => Column(crossAxisAlignment:CrossAxisAlignment.start, children:[
    const Text('Toca el mapa para colocar el punto seleccionado. Puedes mover el mapa y acercar/alejar.', style:TextStyle(fontSize:13)),
    const SizedBox(height:8),
    SizedBox(height:330, child: FlutterMap(
      options: MapOptions(initialCenter:riberalta, initialZoom:14, onTap:(tap,p) {
        setState(() { if(choosing=='pickup') pickup=p; else destination=p; });
        if (pickup != null && destination != null) calculateRoadRoute();
      }),
      children:[
        TileLayer(urlTemplate:'https://tile.openstreetmap.org/{z}/{x}/{y}.png', userAgentPackageName:'bo.puertaapuerta.delivery'),
        if(roadRoute.length>1) PolylineLayer(polylines:[Polyline(points:roadRoute,strokeWidth:5,color:Colors.green)]),
        MarkerLayer(markers:[
          if(pickup!=null) Marker(point:pickup!, width:42,height:48,child:const Icon(Icons.location_on,color:Colors.green,size:42)),
          if(destination!=null) Marker(point:destination!,width:42,height:48,child:const Icon(Icons.flag,color:Colors.red,size:38)),
          if(customerDriverPosition!=null) Marker(point:customerDriverPosition!,width:42,height:48,child:const Icon(Icons.delivery_dining,color:Colors.blue,size:40)),
          if(driverPosition!=null) Marker(point:driverPosition!,width:42,height:48,child:const Icon(Icons.delivery_dining,color:Colors.blue,size:40)),
        ])
      ],
    )),
    Wrap(spacing:8, children:[
      ChoiceChip(label:const Text('Marcar recogida'),selected:choosing=='pickup',onSelected:(_)=>setState(()=>choosing='pickup')),
      ChoiceChip(label:const Text('Marcar entrega'),selected:choosing=='destination',onSelected:(_)=>setState(()=>choosing='destination')),
    ]),
    Text('Recogida: ${pickup==null?'Sin marcar':'${pickup!.latitude.toStringAsFixed(5)}, ${pickup!.longitude.toStringAsFixed(5)}'}'),
    Text('Entrega: ${destination==null?'Sin marcar':'${destination!.latitude.toStringAsFixed(5)}, ${destination!.longitude.toStringAsFixed(5)}'}'),
    if(routeLoading) const Padding(padding:EdgeInsets.only(top:6),child:Text('Calculando ruta por calles...')),
  ]);

  Widget customerView() => ListView(padding:const EdgeInsets.all(16), children:[
    const Text('Solicitar Delivery',style:TextStyle(fontSize:22,fontWeight:FontWeight.bold)),
    TextField(controller:name,decoration:const InputDecoration(labelText:'Tu nombre')),
    TextField(controller:phone,keyboardType:TextInputType.phone,decoration:const InputDecoration(labelText:'Teléfono / WhatsApp')),
    const SizedBox(height:12), mapPicker(),
    const SizedBox(height:12),
    FilledButton.icon(onPressed:busy?null:requestDelivery,icon:const Icon(Icons.send),label:Text(busy?'Enviando...':'Solicitar entrega')),
    if(activeOrderId!=null) OutlinedButton(onPressed:loadCustomerLocation,child:const Text('Actualizar ubicación del repartidor')),
    if(note.isNotEmpty) Padding(padding:const EdgeInsets.only(top:12),child:Text(note)),
  ]);

  Widget driverView() => ListView(padding:const EdgeInsets.all(16),children:[
    const Text('Panel del repartidor',style:TextStyle(fontSize:22,fontWeight:FontWeight.bold)),
    TextField(controller:driverName,decoration:const InputDecoration(labelText:'Nombre del repartidor')),
    TextField(controller:driverKey,obscureText:true,decoration:const InputDecoration(labelText:'Clave de repartidores')),
    const SizedBox(height:12),
    FilledButton(onPressed:loadDriverOrders,child:const Text('Ver pedidos disponibles')),
    if(driverPosition!=null) SizedBox(height:260,child:FlutterMap(options:MapOptions(initialCenter:driverPosition!,initialZoom:16),children:[TileLayer(urlTemplate:'https://tile.openstreetmap.org/{z}/{x}/{y}.png',userAgentPackageName:'bo.puertaapuerta.delivery'),MarkerLayer(markers:[Marker(point:driverPosition!,child:const Icon(Icons.delivery_dining,color:Colors.blue,size:42))])])),
    if(note.isNotEmpty) Padding(padding:const EdgeInsets.all(8),child:Text(note)),
    ...orders.map((o)=>Card(child:ListTile(title:Text('Pedido #${o['id']} · ${o['status']}'),subtitle:Text('Recogida: ${o['pickup']}\nEntrega: ${o['destination']}'),trailing:o['status']=='Pendiente'?IconButton(icon:const Icon(Icons.check_circle,color:Colors.green),onPressed:()=>accept(o)):const Icon(Icons.delivery_dining)))),
  ]);

  @override
  void dispose() { polling?.cancel(); gps?.cancel(); name.dispose();phone.dispose();pickupText.dispose();destinationText.dispose();driverName.dispose();driverKey.dispose();super.dispose(); }

  @override
  Widget build(BuildContext context) => Scaffold(
    appBar:AppBar(title:const Text('Puerta a Puerta DELIVERY'),backgroundColor:const Color(0xff16834a),foregroundColor:Colors.white),
    body: tab==0?customerView():driverView(),
    bottomNavigationBar:NavigationBar(selectedIndex:tab,onDestinationSelected:(v)=>setState(()=>tab=v),destinations:const[
      NavigationDestination(icon:Icon(Icons.shopping_bag_outlined),label:'Cliente'),
      NavigationDestination(icon:Icon(Icons.delivery_dining),label:'Repartidor'),
    ]),
  );
}
